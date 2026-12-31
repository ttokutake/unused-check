// 修正対象は入口が1つの非公開 ESM アプリに限定する。引数のパスからファイルを探索しない。
use super::*;
use oxc_ast::ast::Statement;
use std::{io::Write, process::Command};

fn source(path: &str) -> bool {
    let Some((name, ext)) = path.strip_prefix("src/").and_then(|s| s.rsplit_once('.')) else {
        return false;
    };
    matches!(ext, "js" | "ts")
        && !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn scope(g: &Graph, target: &str) -> Result<()> {
    let pkg = &g.manifests["package.json"];
    if !source(target)
        || !g.files.contains(target)
        || g.roots.contains_key(target)
        || pkg["private"] != true
        || pkg["type"] != "module"
        || !pkg["main"].as_str().is_some_and(|s| {
            source(s.trim_start_matches("./")) && g.roots.contains_key(s.trim_start_matches("./"))
        })
        || !pkg.as_object().is_some_and(|p| {
            p.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "name" | "private" | "type" | "main" | "version" | "license" | "description"
                )
            })
        })
        || !g.warnings.is_empty()
        || !g.missing.is_empty()
        || !g.ignored.is_empty()
        || !g.imports.is_empty()
        || g.files.iter().any(|p| {
            !source(p)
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
    Ok(())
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
        let cap = SIMPLE.captures(raw).ok_or("unsupported declaration")?;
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
    scope(g, target)?;
    if used.len() != g.files.len() {
        return Err("unreachable inputs".into());
    }
    let unused = candidates(&data["modules"], target);
    let mut modules = BTreeMap::new();
    let mut changes = vec![];
    let mut update = None;
    for file in g.files.iter().filter(|p| source(p)) {
        let text = read(file)?;
        let (before, facts) = scan(file, &text, g, &unused)?;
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
                != unused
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
    if apply && let Some((before, after)) = update {
        replace(target, &before, &after)?
    }
    changes.reverse();
    println!(
        "{}",
        json!({"file":target,"applied":apply&&!changes.is_empty(),"edits":changes})
    );
    Ok(false)
}
