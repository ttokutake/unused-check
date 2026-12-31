// 修正対象は入口と利用先を確認できる非公開 ESM アプリに限定する。引数のパスからファイルを探索しない。
mod assets;
pub(super) use assets::asset;
mod typed;
pub(super) use typed::type_leaf;
mod worker;
mod workflow;
use super::*;
use oxc_ast::ast::Statement;
use std::{io::Write, process::Command};

fn source(path: &str) -> bool {
    flat_source(path, "src/")
}
fn flat_source(path: &str, dir: &str) -> bool {
    let Some((name, ext)) = path.strip_prefix(dir).and_then(|s| s.rsplit_once('.')) else {
        return false;
    };
    matches!(ext, "js" | "ts")
        && !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

// Vite の入口は単一 HTML から確認する。ライブラリ設定・追加のツールは許可しない。
fn vite_entry(g: &Graph) -> Result<String> {
    let pkg = &g.manifests["package.json"];
    if !ci::vite::manifest(pkg)
        || pkg.get("dependencies").is_some()
        || !pkg["devDependencies"]
            .as_object()
            .is_some_and(|d| d.len() == 1 && d.contains_key("vite"))
        || pkg["scripts"] != json!({"build":"vite build"})
    {
        return Err("unsupported Vite package".into());
    }
    ci::vite::entry(g)
        .filter(|path| source(path) && path.ends_with(".ts"))
        .ok_or_else(|| "unsupported Vite entry".into())
}

fn scope(g: &Graph, target: Option<&str>) -> Result<Option<String>> {
    let pkg = &g.manifests["package.json"];
    let vite = if target.is_none() && g.files.contains("index.html") {
        Some(vite_entry(g)?)
    } else {
        None
    };
    let main = pkg["main"].as_str().is_some_and(|s| {
        source(s.trim_start_matches("./")) && g.roots.contains_key(s.trim_start_matches("./"))
    }) && pkg.as_object().is_some_and(|p| {
        p.keys().all(|k| {
            matches!(
                k.as_str(),
                "name" | "private" | "type" | "main" | "version" | "license" | "description"
            )
        })
    });
    if target.is_some_and(|t| !source(t) || !g.files.contains(t) || g.roots.contains_key(t))
        || pkg["private"] != true
        || pkg["type"] != "module"
        || (vite.is_none() && !main)
        || !g.warnings.is_empty()
        || !g.missing.is_empty()
        || !g.ignored.is_empty()
        || !g.imports.is_empty()
        || g.files.iter().any(|p| {
            !source(p)
                && !(vite.is_some() && p == "index.html")
                && !(target.is_none() && p == ".unused-check-ignore")
                && !matches!(
                    p.as_str(),
                    "package.json" | "LICENSE" | ".gitignore" | "pnpm-lock.yaml" | ".node-version"
                )
        })
    {
        return Err("unsupported export fix boundary".into());
    }
    for dir in [".", "src"] {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| "invalid path")?;
            if dir == "." && name == ".git" {
                continue;
            }
            let ty = entry.file_type()?;
            if dir == "." && name == "src" && ty.is_dir() {
                continue;
            }
            let file = if dir == "src" {
                format!("src/{name}")
            } else {
                name
            };
            if !ty.is_file() || !g.files.contains(&file) {
                return Err("untracked or linked input".into());
            }
        }
    }
    Ok(vite)
}

#[derive(Default)]
struct Scan {
    edits: Vec<(usize, String)>,
    bindings: BTreeMap<String, usize>,
    exports: BTreeSet<String>,
}

// Oxc で文を区切り、単純な宣言だけを認める。未知の構文が1つでもあれば全体を見送る。
fn scan(
    file: &str,
    text: &str,
    g: &Graph,
    unused: &BTreeSet<String>,
) -> Result<(Scan, super::super::modules::Facts)> {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::from_path(file)?)
        .with_options(ParseOptions {
            build_module_record: true,
            ..Default::default()
        })
        .parse();
    if parsed.fatal_error
        || !parsed.diagnostics.is_empty()
        || !parsed.program.comments.is_empty()
        || parsed.program.hashbang.is_some()
        || !parsed.program.directives.is_empty()
    {
        return Err("unsupported source for export fix".into());
    }
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    if !built.diagnostics.is_empty() {
        return Err("invalid bindings".into());
    }
    let sem = &built.semantic;
    let record = parsed.module_record.ok_or("missing module record")?;
    let mut targets = BTreeMap::new();
    for spec in record.requested_modules.keys() {
        let name = spec.as_str();
        let dest = format!("src/{}", name.strip_prefix("./").ok_or("non-local import")?);
        if !source(&dest) || !g.files.contains(&dest) {
            return Err("inexact import".into());
        }
        targets.insert(name.to_string(), dest);
    }
    let mut scan = Scan::default();
    let mut module = false;
    // 型リテラルは静的なプロパティ名と単純な型名だけに制限する。
    static SIMPLE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(
        r"(?x)^ (?:export[\x20\t]+)?
        (?:
          const[\x20\t]+([A-Za-z_]\w*)\s*=\s*(?:[A-Za-z_]\w*|[0-9]+)
        | type[\x20\t]+([A-Za-z_]\w*)\s*=\s*
          (?:[A-Za-z_]\w*|\{\s*(?:[A-Za-z_]\w*\s*:\s*[A-Za-z_]\w*\s*;?\s*)+\})
        | function[\x20\t]+([A-Za-z_]\w*)\s*\(\s*\)\s*\{\s*return[\x20\t]+(?:[A-Za-z_]\w*|[0-9]+);?\s*\}
        );?$").unwrap()
    });
    // 辞書の値にローカル型を使う形だけ追加する。従来の main モードには広げない。
    static DICTIONARY: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(
            r"(?x)^(?:export[\x20\t]+)?type[\x20\t]+([A-Za-z_]\w*)\s*=\s*
              \{(?:\s*[A-Za-z_]\w*\s*:\s*
               (?:[A-Za-z_]\w*|Record\s*<\s*string\s*,\s*[A-Za-z_]\w*\s*>)\s*;)+\s*\};?$",
        )
        .unwrap()
    });
    for stmt in &parsed.program.body {
        if let Statement::ImportDeclaration(d) = stmt {
            if d.specifiers.iter().flatten().any(|x| {
                !matches!(
                    x,
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(_)
                )
            }) || d.with_clause.is_some()
            {
                return Err("unsupported import".into());
            }
            module = true;
            continue;
        }
        let span = stmt.span();
        let raw = span.source_text(text);
        let cap = SIMPLE
            .captures(raw)
            .or_else(|| {
                if g.files.contains("index.html") && file.ends_with(".ts") {
                    DICTIONARY.captures(raw)
                } else {
                    None
                }
            })
            .ok_or("unsupported declaration")?;
        let name = cap.iter().skip(1).flatten().next().unwrap().as_str();
        let sym = sem
            .scoping()
            .get_root_binding(name.into())
            .ok_or("missing binding")?;
        if scan
            .bindings
            .insert(name.into(), sem.symbol_references(sym).count())
            .is_some()
        {
            return Err("merged declaration".into());
        }
        if matches!(stmt, Statement::ExportDeclaration(_)) && raw.starts_with("export") {
            module = true;
            scan.exports.insert(name.into());
            if unused.contains(name) {
                scan.edits.push((span.start as usize, name.into()));
            }
        }
    }
    if !module {
        return Err("would lose module scope".into());
    }
    Ok((
        scan,
        super::super::modules::Facts::collect(file, &record, sem, &targets),
    ))
}

fn candidates(report: &Value, target: &str) -> BTreeSet<String> {
    ["types", "exports"]
        .into_iter()
        .flat_map(|k| report["issues"][k].as_array().into_iter().flatten())
        .filter(|x| x["file"] == target)
        .filter_map(|x| x["name"].as_str().map(String::from))
        .collect()
}

fn replace(target: &str, before: &str, after: &str) -> Result<()> {
    let meta = fs::symlink_metadata(target)?;
    if !meta.is_file() || meta.permissions().readonly() {
        return Err("not a writable regular file".into());
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
        return Err("linked file".into());
    }
    let index = Command::new("git")
        .args(["ls-files", "--stage", "--", target])
        .output()?;
    if !index.status.success()
        || !(index.stdout.starts_with(b"100644 ") || index.stdout.starts_with(b"100755 "))
        || !Command::new("git")
            .args(["diff-files", "--quiet", "--", target])
            .status()?
            .success()
    {
        return Err("target must match the Git index".into());
    }
    let tmp = format!("{target}.unused-check-{}", std::process::id());
    let mut staged = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let result = (|| -> Result<()> {
        staged.set_permissions(meta.permissions())?;
        staged.write_all(after.as_bytes())?;
        staged.sync_all()?;
        drop(staged);
        if read(target)? != before {
            return Err("source changed".into());
        }
        fs::rename(&tmp, target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(super) fn run(
    g: &Graph,
    used: &BTreeSet<&String>,
    data: &Value,
    target: &str,
    apply: bool,
) -> Result<bool> {
    scope(g, Some(target))?;
    if used.len() != g.files.len() {
        return Err("unreachable inputs".into());
    }
    let unused = candidates(&data["modules"], target);
    let (changes, update) = plan(g, used, target, &unused)?;
    if apply && let Some((before, after)) = update {
        replace(target, &before, &after)?
    }

    println!(
        "{}",
        json!({"file":target,"applied":apply&&!changes.is_empty(),"edits":changes})
    );
    Ok(false)
}

type Edits = (Vec<Value>, Option<(String, String)>);
fn plan(
    g: &Graph,
    used: &BTreeSet<&String>,
    target: &str,
    unused: &BTreeSet<String>,
) -> Result<Edits> {
    let mut modules = BTreeMap::new();
    let mut changes = vec![];
    let mut update = None;
    for file in g.files.iter().filter(|p| source(p)) {
        let text = read(file)?;
        let (before, facts) = scan(file, &text, g, unused)?;
        if file != target || unused.is_empty() {
            modules.insert(file.clone(), facts);
            continue;
        }
        let mut after = text.clone();
        for (pos, name) in before.edits.iter().rev() {
            changes.push(json!({"name":name,"line":text[..*pos].bytes().filter(|b|*b==b'\n').count()+1,"byte":pos,"remove":"export"}));
            after.replace_range(*pos..*pos + 6, "");
        }
        let (check, facts) = scan(file, &after, g, &BTreeSet::new())?;
        if before.bindings != check.bindings
            || before
                .exports
                .difference(&check.exports)
                .cloned()
                .collect::<BTreeSet<_>>()
                != *unused
            || !check.exports.is_subset(&before.exports)
        {
            return Err("binding verification failed".into());
        }
        modules.insert(file.clone(), facts);
        update = Some((text, after));
    }
    let verified = super::super::modules::report(&modules, used, &g.roots, &g.edges);
    if !candidates(&verified, target).is_empty() || changes.len() != unused.len() {
        return Err("export verification failed".into());
    }
    changes.reverse();
    Ok((changes, update))
}

pub(super) enum Mode {
    Preview,
    Apply,
    Trial(String, String),
    TrialBatch(BTreeMap<String, String>),
    Verify(Vec<Value>),
}

fn git(args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git").args(args).output()?;
    if !out.status.success() {
        return Err("cannot verify Git state".into());
    }
    Ok(out.stdout)
}

// 許可した追跡入力を検証し、フィルターやフックを実行しない。
pub(super) fn clean(files: &HashSet<String>) -> Result<bool> {
    clean_after(files, &BTreeMap::new())
}

fn clean_after(files: &HashSet<String>, written: &BTreeMap<String, String>) -> Result<bool> {
    let react = typed::profile(files);
    let jobs = workflow::profile(files);
    let assets = assets::profile(files);
    if !fs::symlink_metadata(".git")?.is_dir()
        || !git(&["rev-parse", "--show-prefix"])?
            .iter()
            .all(u8::is_ascii_whitespace)
        || !react
            && !jobs
            && files.iter().any(|p| {
                !source(p)
                    && !(assets && assets::allowed(p))
                    && !(p == "pnpm-lock.yaml" && files.contains("index.html"))
                    && !matches!(
                        p.as_str(),
                        "package.json"
                            | "index.html"
                            | ".unused-check-ignore"
                            | ".gitignore"
                            | "LICENSE"
                            | ".node-version"
                    )
            })
    {
        return Err("unsupported autofix project".into());
    }
    if assets && !git(&["ls-files", "--others", "-z"])?.is_empty() {
        return Err("untracked Vite input".into());
    }
    if jobs {
        workflow::inputs(files)?;
    } else if worker::profile(files) {
        worker::inputs(files)?;
    } else if react {
        typed::inputs(files)?;
    }
    if !jobs && !fs::symlink_metadata("src")?.is_dir()
        || git(&["ls-files", "--stage", "-z"])?
            .split(|b| *b == 0)
            .any(|row| !row.is_empty() && !row.starts_with(b"100644 "))
        || [
            "MERGE_HEAD",
            "REBASE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "index.lock",
            "rebase-apply",
            "rebase-merge",
        ]
        .iter()
        .any(|f| std::path::Path::new(".git").join(f).exists())
    {
        return Err("unsupported Git input or operation in progress".into());
    }
    if !git(&[
        "diff-index",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--name-only",
        "HEAD",
        "--",
    ])?
    .is_empty()
    {
        return Ok(false);
    }
    for file in files {
        if !std::path::Path::new(file).try_exists()? {
            return Ok(false);
        }
        let meta = fs::symlink_metadata(file)?;
        if !meta.is_file() || meta.permissions().readonly() {
            return Err("unsafe input".into());
        }
        #[cfg(unix)]
        if std::os::unix::fs::MetadataExt::nlink(&meta) != 1
            || std::os::unix::fs::MetadataExt::mode(&meta) & 0o111 != 0
        {
            return Err("linked or executable input".into());
        }
        let path = std::env::current_dir()?.canonicalize()?.join(file);
        if path.canonicalize()? != path {
            return Err("unsafe input path".into());
        }
        let expected = if let Some(text) = written.get(file) {
            text.as_bytes().to_vec()
        } else {
            git(&["cat-file", "blob", &format!("HEAD:{file}")])?
        };
        if fs::read(path)? != expected {
            return Ok(false);
        }
    }
    Ok(true)
}

fn ordinary_name(file: &str) -> bool {
    let stem = file
        .rsplit('/')
        .next()
        .unwrap()
        .split('.')
        .next()
        .unwrap()
        .to_ascii_lowercase();
    ![
        "config",
        "generated",
        "gen",
        "preload",
        "bootstrap",
        "init",
        "install",
        "app",
        "server",
        "client",
        "middleware",
        "env",
        "tool",
        "license",
        "lock",
        "index",
        "worker",
        "manifest",
        "setup",
        "test",
        "build",
        "vite",
        "entry",
        "plugin",
        "favicon",
        "route",
        "main",
        "cli",
        "service",
        "register",
    ]
    .iter()
    .any(|word| stem.contains(word))
}

fn removable(file: &str, text: &str) -> bool {
    ordinary_name(file) && Regex::new(r#"^\s*export\s+const\s+[a-zA-Z_]\w*\s*=\s*(?:[0-9]+|true|false|"[a-zA-Z0-9 _-]+"|'[a-zA-Z0-9 _-]+');?\s*$"#).unwrap().is_match(text)
}

// 計画時に開いた実体を保持し、パスの差し替えやハードリンクを検出する。
fn pin(path: &str) -> Result<fs::File> {
    if (source(path) || asset(path))
        && Command::new("git")
            .args(["check-ignore", "--quiet", "--no-index", "--", path])
            .status()?
            .code()
            != Some(1)
    {
        return Err("ignored or unverifiable deletion path".into());
    }
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file()
        || meta.permissions().readonly()
        || fs::canonicalize(path)? != fs::canonicalize(".")?.join(path)
    {
        return Err("unsafe deletion path".into());
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 読み取りと移動のみ共有し、再解析ポイントをたどらない。
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_DELETE: u32 = 4;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        opts.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path)?;
    identity(&file)?;
    Ok(file)
}

#[cfg(unix)]
fn identity(file: &fs::File) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.mode() & 0o111 != 0 {
        return Err("linked or executable file".into());
    }
    Ok((m.dev(), m.ino()))
}

#[cfg(windows)]
fn identity(file: &fs::File) -> Result<(u64, u64)> {
    let info = winapi_util::file::information(file)?;
    // ディレクトリ、再解析ポイント、隠し・システムファイルは扱わない。
    if info.number_of_links() != 1
        || info.file_attributes() & (0x10 | 0x400 | 0x02 | 0x04) != 0
        || info.file_index() == 0
    {
        return Err("unsafe Windows file".into());
    }
    Ok((info.volume_serial_number(), info.file_index()))
}

// 識別情報を検査したハンドルから直接読み、バイナリも変換せず照合する。
fn same_file(path: &str, id: (u64, u64), expected: &[u8]) -> Result<bool> {
    use std::io::Read;
    let mut file = pin(path)?;
    if identity(&file)? != id || file.metadata()?.len() != expected.len() as u64 {
        return Ok(false);
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes == expected)
}

fn remove_checked(path: &str, expected: &[u8], original: fs::File) -> Result<()> {
    let id = identity(&original)?;
    if !same_file(path, id, expected)? {
        return Err("input changed before deletion".into());
    }
    let dir = format!(".unused-check-{}", std::process::id());
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(&dir)?;
    #[cfg(windows)]
    fs::create_dir(&dir)?;
    let tmp = format!("{dir}/source");
    fs::rename(path, &tmp)?;
    // 不一致なら退避先を残す。元のパスに別のファイルを上書きしない。
    if !same_file(&tmp, id, expected).unwrap_or(false) {
        return Err(format!("input changed; inspect {tmp}").into());
    }
    fs::remove_file(tmp)?;
    drop(original);
    fs::remove_dir(dir)?;
    Ok(())
}

pub(super) fn automatic(
    g: &Graph,
    used: &BTreeSet<&String>,
    data: &Value,
    findings: &[Value],
    ignores: &[Value],
    mode: Mode,
) -> Result<bool> {
    if let Mode::Trial(file, _) = mode {
        if worker::profile(&g.files) {
            return worker::verify(g, used, findings);
        }
        return typed::verify(g, used, findings, &file);
    }
    if let Mode::TrialBatch(_) = mode {
        return workflow::verify(g, used, findings);
    }
    if let Mode::Verify(expected) = mode {
        if expected != findings {
            return Err("unexpected diagnostics after autofix".into());
        }
        return Ok(false);
    }
    if assets::profile(&g.files) {
        return assets::run(g, used, findings, ignores, matches!(mode, Mode::Apply));
    }
    if workflow::profile(&g.files) {
        return workflow::run(g, used, findings, ignores, matches!(mode, Mode::Apply));
    }
    if worker::profile(&g.files) {
        return worker::run(g, used, findings, ignores, matches!(mode, Mode::Apply));
    }
    if typed::profile(&g.files) {
        return typed::run(g, used, findings, ignores, matches!(mode, Mode::Apply));
    }
    let vite = scope(g, None)?;
    if findings.iter().any(|v| v["category"] == "ignore") || !g.diagnostics.is_empty() {
        return Err("invalid ignore or incomplete analysis".into());
    }
    // 独立した候補だけを変更する。動的な根拠は ignore の有無にかかわらず拒否する。
    if !g.hints.is_empty() || !g.writes.is_empty() || !g.untracked_reads.is_empty() {
        return Err("incomplete autofix evidence".into());
    }
    let mut changes = vec![];
    // ある診断を除外したファイルを別の診断経由で書き換えない。
    let protected = ignores
        .iter()
        .map(|rule| glob_pattern(rule["target"].as_str().unwrap()))
        .collect::<Result<Vec<_>>>()?;
    let mut updates = BTreeMap::new();
    let mut expected = findings.to_vec();
    let mut remaining = g.files.clone();
    for file in g
        .files
        .iter()
        .filter(|p| source(p))
        .collect::<BTreeSet<_>>()
    {
        let text = read(file)?;
        if g.roots.contains_key(file)
            || vite.as_ref() == Some(file)
            || protected.iter().any(|rule| rule.is_match(file))
        {
            continue;
        }
        if let Some(row) = findings
            .iter()
            .find(|v| v["file"] == *file && v["category"] == "files" && v["confidence"] == "high")
            && g.opaque.is_empty()
            && removable(file, &text)
            && !g
                .edges
                .iter()
                .any(|(from, to, _)| from == file || to == file)
            && !g.directives.iter().any(|(path, ..)| path == file)
            && !used.contains(file)
        {
            changes.push(json!({"file":file,"action":"delete","reason":row["detail"]}));
            remaining.remove(file);
            updates.insert(file, (text, None, Some(pin(file)?)));
            expected.retain(|v| v["file"] != *file);
            continue;
        }
        if !used.contains(file) {
            continue;
        }
        let names = candidates(&data["modules"], file);
        if names.is_empty()
            || names.iter().any(|name| {
                !findings.iter().any(|v| {
                    v["file"] == *file
                        && v["detail"] == *name
                        && if vite.is_some() {
                            file.ends_with(".ts")
                                && v["category"] == "types"
                                && v["usedLocally"] == true
                        } else {
                            matches!(v["category"].as_str(), Some("exports" | "types"))
                        }
                })
            })
        {
            continue;
        }
        let (edits, Some((before, after))) = plan(g, used, file, &names)? else {
            continue;
        };
        changes.push(json!({"file":file,"action":"remove-export","edits":edits}));
        updates.insert(file, (before, Some(after), None));
        expected.retain(|v| {
            !(v["file"] == *file && matches!(v["category"].as_str(), Some("exports" | "types")))
        });
    }
    let apply = matches!(mode, Mode::Apply) && !changes.is_empty();
    if remaining.len() != g.files.len() && updates.values().all(|(_, after, _)| after.is_none()) {
        super::analyze(
            remaining.clone(),
            &["--ci".into()],
            Some(Mode::Verify(expected.clone())),
        )?;
    }
    if apply {
        if !clean(&g.files)? {
            return Err("working tree changed".into());
        }
        scope(g, None)?;
        for (file, (before, after, pinned)) in updates {
            if read(file)? != before {
                return Err("input changed".into());
            }
            if let Some(after) = after {
                replace(file, &before, &after)?
            } else {
                remove_checked(
                    file,
                    before.as_bytes(),
                    pinned.ok_or("missing pinned file")?,
                )?;
            }
        }
        super::analyze(remaining, &["--ci".into()], Some(Mode::Verify(expected)))?;
    }
    println!("{}", json!({"applied":apply,"changes":changes}));
    Ok(false)
}

// 型の違う入口でも、補助関数への束縛と直接呼び出しの条件は共通にする。
fn local_calls(
    sem: &oxc_semantic::Semantic,
    text: &str,
    name: &str,
    scopes: &[oxc_span::Span],
) -> Result<Vec<usize>> {
    let id = sem
        .scoping()
        .get_root_binding(name.into())
        .ok_or("unknown helper")?;
    let mut refs = vec![];
    for r in sem.symbol_references(id) {
        let span = sem.reference_span(r);
        if !scopes.iter().any(|s| s.contains_inclusive(span))
            || !matches!(sem.nodes().parent_kind(r.node_id()),AstKind::CallExpression(c) if c.callee.span()==span && !c.optional)
        {
            return Err("indirect helper use".into());
        }
        refs.push(span.start as usize);
    }
    if refs.is_empty()
        || text.matches(name).count() != refs.len() + 1
        || sem
            .nodes()
            .iter()
            .filter(|n| matches!(n.kind(),AstKind::BindingIdentifier(b) if b.name==name))
            .count()
            != 1
    {
        return Err("ambiguous helper binding".into());
    }
    Ok(refs)
}

fn edit_helper(
    text: &str,
    inspect: impl Fn(&str, bool) -> Result<(usize, Vec<usize>)>,
) -> Result<(String, usize)> {
    let (start, refs) = inspect(text, true)?;
    let mut after = text.to_owned();
    after.replace_range(start..start + "export ".len(), "");
    let (offset, updated) = inspect(&after, false)?;
    if start != offset
        || !updated
            .iter()
            .map(|p| if *p >= start { p + "export ".len() } else { *p })
            .eq(refs)
    {
        return Err("helper references changed".into());
    }
    Ok((after, start))
}
