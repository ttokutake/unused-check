mod ci;
mod css;
mod fix;
mod locals;
mod proof;
mod usage;
mod workspace;
use super::{EXT, tracked::Resolver};
use oxc_allocator::Allocator;
use oxc_ast::ast::{JSXAttributeValue, JSXExpression};
use oxc_ast::{
    AstKind,
    ast::{Argument, Expression},
};
use oxc_parser::{ParseOptions, Parser};
use oxc_semantic::SemanticBuilder;
use oxc_span::{GetSpan, SourceType};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    error::Error,
    fs,
    path::Path,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
fn is_vite(f: &str) -> bool {
    f.rsplit('/').next().is_some_and(|base| {
        base.strip_prefix("vite.config")
            .is_some_and(|ext| EXT.contains(&ext))
    })
}
fn script(f: &str) -> bool {
    EXT.iter().any(|ext| f.ends_with(ext))
}
fn read(f: &str) -> Result<String> {
    let p = std::env::current_dir()?.canonicalize()?.join(f);
    if p.canonicalize()? != p || !p.is_file() {
        return Err(format!("unsafe input {f}").into());
    }
    Ok(fs::read_to_string(p)?)
}
fn capture<'a>(s: &'a str, re: &str) -> Option<&'a str> {
    Regex::new(re)
        .unwrap()
        .captures(s)?
        .get(1)
        .map(|m| m.as_str())
}

fn glob_pattern(p: &str) -> Result<Regex> {
    let pattern = regex::escape(p)
        .replace(r"\*\*/", "(?:.*/)?")
        .replace(r"\*\*", ".*")
        .replace(r"\*", "[^/]*")
        .replace(r"\?", "[^/]");
    Ok(Regex::new(&format!("^{pattern}$"))?)
}

fn local_path(p: &str) -> bool {
    p.starts_with("./") && !p.contains('*') && !p.split('/').any(|part| part == "..")
}

// Normalize repository-relative paths without probing the working tree.
fn relative_output(base: &str, path: &str) -> Option<String> {
    if path.starts_with('/') || path.contains([':', '\\']) {
        return None;
    }
    let mut parts = Vec::new();
    for part in base.split('/').chain(path.split('/')) {
        match part {
            "" | "." => (),
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

// 各ステップ・npm script の先頭の単純な cd だけを解決する。
// && 以外の分岐、変数展開やルート外への移動は元のディレクトリと仮定しない。
fn shell_prefix<'a>(dir: &str, text: &'a str) -> (Option<String>, &'a str) {
    static CD: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(
            r#"^cd[ \t]+(?:--[ \t]+)?(?:"([\w./ -]+)"|'([\w./ -]+)'|([\w./-]+))[ \t]*(?:&&|\r?\n)"#,
        )
        .unwrap()
    });
    let mut cwd = dir.trim_end_matches('/').to_string();
    let mut tail = text.trim_start();
    while let Some(m) = CD.captures(tail) {
        let path = m.iter().skip(1).flatten().next().unwrap().as_str();
        tail = tail[m[0].len()..].trim_start();
        if tail.contains("||") || tail.contains(';') {
            return (None, tail);
        }
        let Some(next) = relative_output(&cwd, path).filter(|_| !path.starts_with('-')) else {
            return (None, tail);
        };
        cwd = next;
    }
    (Some(cwd), tail)
}

// Inspect metadata only, without following links or reading generated content.
fn regular_file(output: &str) -> std::result::Result<fs::Metadata, &'static str> {
    let mut path = std::path::PathBuf::new();
    let mut parts = Path::new(output).components().peekable();
    while let Some(part) = parts.next() {
        let std::path::Component::Normal(name) = part else {
            return Err("unknown");
        };
        path.push(name);
        let info = match fs::symlink_metadata(&path) {
            Ok(info) => info,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err("missing"),
            Err(_) => return Err("unknown"),
        };
        if info.is_symlink() {
            return Err("unknown");
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if info.file_attributes() & 0x400 != 0 {
                return Err("unknown");
            } // Reparse point
        }
        if parts.peek().is_none() {
            return info.is_file().then_some(info).ok_or("unknown");
        }
        if !info.is_dir() {
            return Err("unknown");
        }
    }
    Err("unknown")
}

// 環境変数の例をコマンドと誤認しないよう、ブロック値はまとめて読み取る。
struct Run {
    line: usize,
    anchor: Option<usize>,
    command: Option<String>,
    directory: String,
}
#[derive(Default)]
struct Workflow {
    calls: Vec<(usize, String)>,
    runs: Vec<Run>,
    call_only: bool,
    other_event: bool,
    runtime: String,
    image: Option<(usize, String)>,
    scripts: Vec<(usize, String)>,
}

fn workflow_steps(text: &str, action: bool) -> Workflow {
    let mut result = Workflow::default();
    let mut anchors = BTreeMap::<&str, (usize, String)>::new();
    // 先行するスカラーの別名だけを解決し、文書内のコピー量を制限する。
    let mut remaining = 4 * 1024 * 1024usize;
    let mut steps = None;
    let mut step_key = None;
    let mut step = 0;
    let mut parents = Vec::<(usize, &str, usize)>::new();
    // キーの順序によらず既定値を決めるため、全項目を読んでから解決する。
    let mut directories = BTreeMap::new();

    let mut lines = text.lines().enumerate().peekable();
    let mut runs = Vec::new();
    while let Some((index, line)) = lines.next() {
        let body = line.trim_start();
        let mapping = body.strip_prefix("- ").unwrap_or(body).trim_start();
        if mapping.starts_with('#') {
            continue;
        }
        if mapping.is_empty() {
            continue;
        }
        let indent = line.len() - mapping.len();
        let list_item = body.starts_with("- ");
        let leading = line.len() - body.len();
        if steps.is_some_and(|level| leading < level || (leading == level && !list_item)) {
            steps = None;
            step_key = None;
        }
        if list_item && steps.is_some() && step_key.is_none_or(|previous| indent <= previous) {
            step_key = Some(indent);
            step = index + 1;
        }
        let Some((key, value)) = mapping.split_once(':') else {
            continue;
        };
        let key = key.trim();
        while parents.last().is_some_and(|(level, _, _)| *level >= indent) {
            parents.pop();
        }
        let job = match parents.as_slice() {
            [(_, "jobs", _), (_, _, id), ..] => *id,
            _ => 0,
        };
        // ブロック形式のジョブとステップだけを対象にし、with や env の例を除く。
        let scalar = value.trim().split(" #").next().unwrap().trim();
        let scalar = scalar
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| scalar.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(scalar);
        let step_field = step_key == Some(indent)
            && match parents.as_slice() {
                [(_, "runs", _), (_, "steps", _)] => action,
                [(_, "jobs", _), (_, _, _), (_, "steps", _)] | [(_, "steps", _)] => !action,
                _ => false,
            };
        if action && matches!(parents.as_slice(), [(_, "runs", _)]) {
            match key {
                "using" => result.runtime = scalar.into(),
                "image" => result.image = Some((index + 1, scalar.into())),
                "pre" | "main" | "post" => result.scripts.push((index + 1, scalar.into())),
                _ => {}
            }
        }
        if !action {
            if parents.is_empty() && matches!(key, "on" | "'on'" | "\"on\"") {
                result.call_only = matches!(scalar, "workflow_call" | "[workflow_call]");
            } else if matches!(parents.as_slice(), [(_, "on" | "'on'" | "\"on\"", _)]) {
                if key == "workflow_call" {
                    result.call_only = true;
                } else {
                    result.other_event = true;
                }
            }
        }
        if key == "uses"
            && scalar.starts_with("./")
            && !scalar.contains(['$', '@'])
            && let Some(path) = relative_output("", scalar)
        {
            let job_field = !action && matches!(parents.as_slice(), [(_, "jobs", _), (_, _, _)]);
            if job_field
                && path.starts_with(".github/workflows/")
                && path.matches('/').count() == 2
                && (path.ends_with(".yml") || path.ends_with(".yaml"))
                || step_field && path.starts_with(".github/actions/")
            {
                result.calls.push((index + 1, path));
            }
        }
        if key == "working-directory" {
            let scope = match parents.as_slice() {
                [(_, "defaults", _), (_, "run", _)] => Some(0),
                [(_, "jobs", _), (_, _, _), (_, "defaults", _), (_, "run", _)] => Some(job),
                _ if step_key == Some(indent) => Some(step),
                _ => None,
            };
            if let Some(scope) = scope {
                directories.insert(scope, scalar);
            }
        }
        if value.trim().is_empty() || value.trim_start().starts_with('#') {
            parents.push((indent, key, index + 1));
        }
        if key == "steps" {
            steps = Some(indent);
        }
        let is_run = key == "run" && step_field;
        let mut value = value.trim();
        if let Some(alias) = value.strip_prefix('*') {
            if is_run {
                let name = alias.split_whitespace().next().unwrap_or("");
                let resolved = anchors.get(name).filter(|(_, s)| s.len() <= remaining);
                let command = resolved.map(|(_, s)| {
                    remaining -= s.len();
                    s.clone()
                });
                runs.push((
                    job,
                    step,
                    Run {
                        directory: String::new(),
                        line: index + 1,
                        anchor: resolved.map(|(n, _)| *n),
                        command,
                    },
                ));
            }
            continue;
        }
        let anchor = value
            .strip_prefix('&')
            .and_then(|v| v.split_whitespace().next());
        if let Some(name) = anchor {
            anchors.remove(name);
            value = value[1 + name.len()..].trim_start();
        }
        let marker = value.split_whitespace().next().unwrap_or("");
        let command = if matches!(marker, "|" | "|+" | "|-" | ">" | ">+" | ">-") {
            let indent = line.len() - mapping.len();
            let mut block = Vec::new();
            while let Some(&(_, next)) = lines.peek() {
                if !next.trim().is_empty() && next.len() - next.trim_start().len() <= indent {
                    break;
                }
                lines.next();
                block.push(next.trim());
            }
            block.join(if marker.starts_with('>') { " " } else { "\n" })
        } else if value.starts_with('"') {
            let Ok(decoded) = serde_json::from_str::<String>(value) else {
                continue;
            };
            decoded
        } else if let Some(quoted) = value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
            quoted.replace("''", "'")
        } else {
            value.to_string()
        };
        if let Some(name) = anchor
            && !command.is_empty()
            && !value.starts_with(['[', '{', '#'])
        {
            anchors.insert(name, (index + 1, command.clone()));
        }
        if is_run {
            runs.push((
                job,
                step,
                Run {
                    directory: String::new(),
                    line: index + 1,
                    anchor: None,
                    command: Some(command),
                },
            ));
        }
    }
    result.runs = runs
        .into_iter()
        .map(|(job, step, mut run)| {
            run.directory = [step, job, 0]
                .into_iter()
                .find_map(|key| directories.get(&key).copied())
                .unwrap_or(".")
                .into();
            run
        })
        .collect();
    result
}

struct Graph {
    css: Option<BTreeMap<String, css::Facts>>,
    usage: Option<usage::Evidence>,
    locals: Option<locals::Report>,
    hints: BTreeSet<proof::Hint>,
    references: BTreeSet<(String, usize, &'static str, String)>,
    web_exports: BTreeSet<(String, String)>,
    pending_web: Vec<(String, usize, String, (String, String))>,
    local_use: BTreeMap<(String, String), BTreeSet<usize>>,
    ci_lines: BTreeMap<String, Vec<usize>>,
    missing_lines: BTreeMap<(String, String), usize>,
    directives: Vec<(String, usize, String)>,
    vite_simple: BTreeSet<String>,
    vite_leaves: BTreeMap<(String, String), usize>,
    opaque: BTreeSet<String>,
    check_only: BTreeSet<String>,
    writes: BTreeMap<(String, String, usize), Option<String>>,
    requested_names: BTreeMap<(String, String), BTreeSet<String>>,
    untracked_reads: BTreeSet<(String, usize, String)>,
    evidence: BTreeSet<(String, String, &'static str)>,
    cloudflare: bool,
    modules: BTreeMap<String, super::modules::Facts>,
    packages: BTreeMap<String, String>,
    npm_bins: BTreeMap<String, BTreeSet<String>>,
    aliases: BTreeMap<String, Vec<(String, String)>>,
    subpaths: BTreeSet<(String, String)>,
    catalogs: Value,
    files: HashSet<String>,
    resolver: Resolver,
    public: Option<String>,
    browser: Option<String>,
    worker: Option<String>,
    roots: BTreeMap<String, String>,
    edges: BTreeSet<(String, String, String)>,
    imports: BTreeSet<(String, String)>,
    missing: BTreeSet<(String, String)>,
    git_ignored: BTreeSet<(String, String)>,
    manifests: BTreeMap<String, Value>,
    warnings: Vec<(String, usize, String)>,
    ignored: BTreeSet<String>,
    diagnostics: Vec<String>,
}
impl Graph {
    fn docker_inputs(&mut self, file: &str) -> Result<()> {
        let dir = file.rsplit_once('/').map_or("", |(dir, _)| dir);
        // 専用の除外設定を優先し、規則があれば取り込み対象を推測しない。
        for ignore in [
            format!("{file}.dockerignore"),
            format!("{dir}/.dockerignore"),
        ] {
            if self.files.contains(&ignore) {
                self.edges
                    .insert((file.into(), ignore, "Docker ignore".into()));
                return Ok(());
            }
        }
        let source = read(file)?;
        if source.contains("<<")
            || source
                .lines()
                .any(|line| line.trim_end().ends_with(['\\', '`']))
        {
            return Ok(());
        }
        let input =
            Regex::new(r"(?i)^[ \t]*(COPY|ADD)[ \t]+((?-u:[a-z0-9_./-]+))[ \t]+\S+[ \t]*$")?;
        for (i, line) in source.lines().enumerate() {
            if let Some(m) = input.captures(line)
                && !m[2].starts_with('-')
                && !m[2].ends_with('/')
                && !m[2].split('/').any(|part| part == "..")
                && let Some(path) = relative_output(dir, &m[2])
                && self.files.contains(&path)
            {
                self.edges.insert((
                    file.into(),
                    path,
                    format!("Docker {} at line {}", m[1].to_ascii_uppercase(), i + 1),
                ));
            }
        }
        Ok(())
    }
    fn root(&mut self, f: &str, why: &str) {
        let f = f.trim_start_matches("./");
        if self.files.contains(f) {
            if let Some(info) = &mut self.usage {
                info.entries.insert((f.into(), why.into()));
            }
            self.roots.insert(f.into(), why.into());
        }
    }
    fn link(&mut self, from: &str, base: &str, spec: &str, why: &str) {
        self.connect(from, base, spec, why);
    }
    fn local_target(&self, base: &str, spec: &str) -> Option<String> {
        let path = spec.split(['?', '#']).next().unwrap();
        if path.is_empty() || path.starts_with("//") || path.contains(':') {
            return None;
        }
        let mut dest = None;
        if (path.starts_with('/') || base == "index.html")
            && let Some(dir) = &self.public
        {
            let f = format!("{dir}/{}", path.trim_start_matches('/'));
            if self.files.contains(&f) {
                dest = Some(f);
            }
        }
        let resolved = dest.or_else(|| {
            if let Some(relative) = path.strip_prefix('/') {
                Some(format!(
                    "{}{relative}",
                    self.browser.as_deref().unwrap_or("")
                ))
            } else {
                self.resolver.resolve(base, &format!("./{path}"))
            }
        });
        resolved.filter(|t| self.files.contains(t))
    }
    fn connect(&mut self, from: &str, base: &str, spec: &str, why: &str) -> bool {
        if let Some(target) = self.local_target(base, spec) {
            self.edges.insert((from.into(), target, why.into()));
            true
        } else {
            false
        }
    }
    // Bound expansion to a literal assignment immediately before the command.
    // Never consult the host environment or evaluate shell expressions.
    fn shell_paths(&mut self, source: &str, base: &str, text: &str, line: usize, label: &str) {
        if !text.contains('$') {
            return;
        }
        static TARGET: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
            Regex::new(
            r#"(?m)(?:^|&&|;)[ \t]*(?:node|tsx)[ \t]+("[^"\n]*\$[^"\n]*"|[^'"\s;&|]*\$[^\s;&|]*)"#).unwrap()
        });
        static ASSIGN: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
            Regex::new(r#"^(?:export[ \t]+)?([a-zA-Z_]\w*)=([\w./-]+)$"#).unwrap()
        });
        for cap in TARGET.captures_iter(text) {
            let path = cap[1].trim_matches('"');
            if path.starts_with('-') {
                continue;
            }
            let before = text[..cap.get(0).unwrap().start()].trim_end();
            if let Some(binding) = ASSIGN.captures(before) {
                let name = &binding[1];
                let tail = path.strip_prefix(&format!("${{{name}}}")).or_else(|| {
                    path.strip_prefix(&format!("${name}"))
                        .filter(|rest| rest.is_empty() || rest.starts_with('/'))
                });
                if let Some(rest) = tail
                    && rest
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
                    && !binding[2].starts_with('/')
                    && self.connect(
                        source,
                        base,
                        &format!("{}{rest}", &binding[2]),
                        &format!("{label} via ${name}"),
                    )
                {
                    continue;
                }
            }
            self.warnings.push((
                source.into(),
                line,
                format!("dynamic script target in {label}"),
            ));
        }
    }
    fn commands(&mut self, actions: bool, fixing: bool) -> Result<()> {
        for name in [
            "package.json",
            "README.md",
            "tsconfig.json",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            "biome.json",
            "biome.jsonc",
            "renovate.json",
            "renovate.jsonc",
            "knip.json",
            ".unused-check-ignore",
        ] {
            self.root(name, "project configuration or entry");
        }
        let command = Regex::new(
            r"(?:^|^run:\s+|^[- ]+run:\s+|\$\(|&&\s*|`)(?:node|python3?|bash|sh)\s+(?:--\S+\s+)*([\w./-]+\.(?:[cm]?[jt]sx?|py|sh))\b",
        )?;
        let links = Regex::new(r"\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+[^)]*)?\)")?;
        let comments = Regex::new("(?s)<!--.*?-->")?;
        for f in self.files.iter().cloned().collect::<BTreeSet<_>>() {
            if matches!(
                f.rsplit('/').next(),
                Some(".gitignore" | ".gitattributes" | ".node-version" | "LICENSE" | "NOTICE")
            ) {
                self.root(&f, "repository metadata");
            }
            let workflow = actions
                && f.starts_with(".github/workflows/")
                && f.matches('/').count() == 2
                && (f.ends_with(".yml") || f.ends_with(".yaml"));
            let action = actions
                && f.starts_with(".github/actions/")
                && (f.ends_with("/action.yml") || f.ends_with("/action.yaml"));
            if workflow || action {
                let workflow_text = read(&f)?;
                // リポジトリ外の呼び出し元を列挙できないため、除外の有無によらず変更しない。
                if fixing && (action || workflow_text.contains("workflow_call")) {
                    return Err("external Actions consumers possible".into());
                }
                let steps = workflow_steps(&workflow_text, action);
                if workflow && (!steps.call_only || steps.other_event) {
                    self.root(&f, "GitHub Actions workflow");
                }
                if action && steps.runtime != "composite" {
                    let dir = f.rsplit_once('/').unwrap().0;
                    // ランナーの DockerUtil と同じ名前判定。リモート画像や式は解決しない。
                    if steps.runtime == "docker"
                        && let Some((line, image)) = steps.image
                        && !image.contains('$')
                        && let Some(path) = relative_output(dir, &image)
                        && let Some(name) = image.rsplit('/').next()
                        && (name.to_ascii_lowercase().starts_with("dockerfile.")
                            || name.to_ascii_lowercase().ends_with("dockerfile"))
                        && self.files.contains(&path)
                    {
                        self.docker_inputs(&path)?;
                        self.edges.insert((
                            f.clone(),
                            path,
                            format!("action Dockerfile at line {line}"),
                        ));
                    }
                    if matches!(steps.runtime.as_str(), "node16" | "node20" | "node24") {
                        for (line, script) in steps.scripts {
                            if let Some(path) = relative_output(dir, &script)
                                && self.files.contains(&path)
                            {
                                self.edges.insert((
                                    f.clone(),
                                    path,
                                    format!("action script at line {line}"),
                                ));
                            }
                        }
                    }
                    continue;
                }
                for (line, path) in steps.calls {
                    let target = if path.starts_with(".github/actions/") {
                        // 定義ファイルがない場合だけ直接 Dockerfile を選ぶ。
                        ["action.yml", "action.yaml", "Dockerfile", "dockerfile"]
                            .map(|name| format!("{path}/{name}"))
                            .into_iter()
                            .find(|p| self.files.contains(p))
                    } else {
                        self.files.contains(&path).then_some(path)
                    };
                    if let Some(target) = target {
                        if target.ends_with("/Dockerfile") || target.ends_with("/dockerfile") {
                            self.docker_inputs(&target)?;
                        }
                        self.edges.insert((
                            f.clone(),
                            target,
                            format!("workflow uses at line {line}"),
                        ));
                    }
                }
                if workflow && ci::check_only_workflow(&workflow_text) {
                    self.check_only.insert(f.clone());
                }
                for Run {
                    line: line_no,
                    anchor,
                    command: run,
                    directory,
                } in steps.runs
                {
                    let Some(run) = run else {
                        self.warnings.push((
                            f.clone(),
                            line_no,
                            "unresolved workflow run alias".into(),
                        ));
                        continue;
                    };
                    let mut why = format!("workflow run at line {line_no}");
                    if let Some(def) = anchor {
                        why.push_str(&format!(" from anchor at line {def}"));
                    }
                    let directory = relative_output("", &directory).filter(|_| {
                        !directory.is_empty() && !directory.contains(['$', '*', '&', '~'])
                    });
                    let (dir, tail) = directory
                        .as_deref()
                        .map_or((None, run.as_str()), |d| shell_prefix(d, &run));
                    let changed = tail != run.trim_start();
                    let mut known = dir.is_some();
                    let dir = dir.unwrap_or_default();
                    let base = if dir.is_empty() {
                        "package.json".to_string()
                    } else {
                        why.push_str(&format!(" in {dir}"));
                        format!("{dir}/package.json")
                    };
                    if known {
                        self.shell_paths(&f, &base, tail, line_no, &why);
                    }
                    for line in tail.lines().map(str::trim).filter(|s| !s.starts_with('#')) {
                        for args in workspace::script_commands(line) {
                            let argv = workspace::command_args(&args);
                            if directory.is_some() {
                                self.command_tools(&f, argv);
                            }
                            if let Some((tool, rest)) = argv.split_first() {
                                if matches!(tool.as_str(), "cd" | "pushd" | "popd") {
                                    known = false;
                                }
                                let script = matches!(
                                    tool.as_str(),
                                    "node" | "tsx" | "python" | "python3" | "bash" | "sh"
                                );
                                // cd 後の起動経路は従来の修正用の証明に含めない。
                                if fixing && script && (changed || !known) {
                                    return Err("unsupported shell directory for autofix".into());
                                }
                                if !known {
                                    if script {
                                        let reason = if directory.is_none() {
                                            "unknown workflow working-directory"
                                        } else {
                                            "unknown shell directory"
                                        };
                                        self.warnings.push((f.clone(), line_no, reason.into()));
                                        if let Some(hint) = rest
                                            .first()
                                            .and_then(|arg| proof::Hint::script(&f, line_no, arg))
                                        {
                                            self.hints.insert(hint);
                                        }
                                    }
                                    continue;
                                }
                                match tool.as_str() {
                                    "node" | "tsx" => {
                                        self.node_command(&f, &base, rest, line_no, &why)
                                    }
                                    "python" | "python3" | "bash" | "sh" => {
                                        if let Some(path) = rest.first()
                                            && !path.starts_with('-')
                                            && !path.contains('$')
                                        {
                                            self.connect(&f, &base, path, &why);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
            if f.ends_with(".md") {
                let text = read(&f)?;
                let mut fence = false;
                for line in comments.replace_all(&text, "").lines().map(str::trim) {
                    if line.starts_with("```") {
                        fence = !fence;
                        continue;
                    }
                    if !fence {
                        for link in links.captures_iter(line) {
                            let path = link[1].split(['?', '#']).next().unwrap();
                            if !path.is_empty() && !path.starts_with("//") && !path.contains(':') {
                                let base = if path.starts_with('/') {
                                    "README.md"
                                } else {
                                    &f
                                };
                                self.connect(
                                    &f,
                                    base,
                                    path.trim_start_matches('/'),
                                    "Markdown link",
                                );
                            }
                        }
                    }
                    if !line.starts_with('#') {
                        for c in command.captures_iter(line) {
                            self.connect(&f, "package.json", &c[1], "script command");
                        }
                    }
                }
            }
            if f == "tsconfig.json" || f.ends_with("/tsconfig.json") {
                let dir = Path::new(&f).parent();
                let mut text = read(&f)?;
                json_strip_comments::strip(&mut text)?;
                let Ok(ts) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if self.owner(&f).trim_end_matches("package.json")
                    == f.trim_end_matches("tsconfig.json")
                {
                    self.ts_paths(&f, &ts["compilerOptions"]);
                }
                for name in ts["compilerOptions"]["types"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    self.evidence
                        .insert((f.clone(), name.into(), "compilerOptions.types"));
                    self.evidence.insert((
                        f.clone(),
                        format!("@types/{}", name.trim_start_matches('@').replace('/', "__")),
                        "compilerOptions.types",
                    ));
                }
                if ts["include"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|p| p == "*.ts"))
                    && ts.get("exclude").is_none()
                {
                    for path in &self.files {
                        if path.ends_with(".d.ts") && Path::new(path).parent() == dir {
                            self.edges.insert((
                                f.clone(),
                                path.clone(),
                                "TypeScript include".into(),
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }
    fn entries(&mut self, cloudflare: bool) -> Result<()> {
        let pkg = &self.manifests["package.json"];
        let build = pkg["scripts"]["build"]
            .as_str()
            .and_then(|s| s.split("&&").next())
            .map(str::trim);
        let configs: Vec<_> = self
            .files
            .iter()
            .filter(|f| !f.contains('/') && is_vite(f))
            .cloned()
            .collect();
        let layout = match configs.as_slice() {
            [] if build == Some("vite build") => Some((String::new(), Some("public".into()))),
            [f] if ci::vite::disabled_public(f) => Some((String::new(), None)),
            [f] if ci::vite::react_config(f) => Some((String::new(), Some("public".into()))),
            [f] => proof::vite_layout(&read(f)?),
            _ => None,
        };
        let entry = layout.as_ref().map_or("index.html".into(), |(prefix, _)| {
            format!("{prefix}index.html")
        });
        self.root(&entry, "HTML entry");
        if cloudflare {
            for f in ["wrangler.jsonc", "wrangler.json"] {
                if self.files.contains(f) {
                    self.root(f, "Cloudflare configuration");
                    let mut config = read(f)?;
                    json_strip_comments::strip(&mut config)?;
                    let data: Value = serde_json::from_str(&config)?;
                    if let Some(entry) = data["main"].as_str() {
                        self.worker = Some(entry.trim_start_matches("./").into());
                        self.root(entry, f);
                        break;
                    }
                }
            }
        }
        let disabled = Regex::new(r"\bpublicDir\s*:\s*false\b")?;
        for ext in EXT {
            let f = format!("vite.config{ext}");
            if self.files.contains(&f) {
                self.root(&f, "Vite config");
                let config = read(&f)?;
                if disabled.is_match(&config) {
                    self.public = None
                } else if let Some(dir) = capture(&config, r#"\bpublicDir\s*:\s*["']([^"']+)["']"#)
                {
                    self.public = Some(dir.trim_start_matches("./").into());
                } else if config.contains("const publicDir =") && config.contains("publicDir,") {
                    self.public=capture(&config,r#"\bcpSync\(\s*["']([^"']+)["']\s*,\s*publicDir\s*,\s*\{\s*recursive:\s*true"#).map(String::from);
                }
            }
        }
        if let Some((prefix, dir)) = layout {
            self.public = dir;
            self.browser = Some(prefix);
        }
        Ok(())
    }
    fn vite_glob(&mut self, f: &str, spec: &str) -> Result<bool> {
        if !["./", "../", "/"]
            .iter()
            .any(|prefix| spec.starts_with(prefix))
            || spec.contains(['[', ']', '{', '}', '!'])
        {
            return Ok(false);
        }
        let mut parts: Vec<_> = f.split('/').collect();
        parts.pop();
        if spec.starts_with('/') {
            parts.clear();
        }
        for part in spec.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    if parts.pop().is_none() {
                        return Ok(false);
                    }
                }
                _ => parts.push(part),
            }
        }
        let pattern = glob_pattern(&parts.join("/"))?;
        for target in &self.files {
            if target != f && pattern.is_match(target) {
                self.edges
                    .insert((f.into(), target.clone(), format!("Vite glob {spec}")));
            }
        }
        Ok(true)
    }
    fn tests(&mut self, manifest: &str, paths: &[&str], why: &str) {
        for f in &self.files {
            let stem = Path::new(f)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if self.owner(f) == manifest
                && script(f)
                && (stem.ends_with(".test") || stem.ends_with(".spec"))
                && (paths.is_empty()
                    || paths.iter().any(|d| {
                        let dir = d.trim_start_matches("./").trim_end_matches('/');
                        let relative = f
                            .strip_prefix(manifest.trim_end_matches("package.json"))
                            .unwrap_or(f);
                        relative == dir || relative.starts_with(&format!("{dir}/"))
                    }))
            {
                if let Some(info) = &mut self.usage {
                    info.entries.insert((f.clone(), why.into()));
                }
                self.roots.insert(f.clone(), why.into());
            }
        }
    }
    fn ignores(&mut self, definition_rules: &mut Vec<ci::ignores::Rule>) -> Result<Vec<Regex>> {
        let mut filters = Vec::new();
        let name = ".unused-check-ignore";
        if self.files.contains(name) {
            let mut seen = HashSet::new();
            let rules = read(name)?;
            for (index, raw) in rules.lines().enumerate() {
                let p = raw.trim();
                if p.is_empty() || p.starts_with('#') {
                    continue;
                }
                if let Some((spec, reason)) = p.split_once(" #") {
                    if let Some(rule) = ci::ignores::parse(spec, reason, index + 1)? {
                        if rule.category == "files" {
                            filters.push(rule.matcher);
                        } else if rule.category.starts_with("css")
                            || rule.category.starts_with("local")
                        {
                            definition_rules.push(rule);
                        }
                    } else {
                        self.diagnostics
                            .push(format!("invalid ignore at line {}", index + 1));
                    }
                    continue;
                }
                if p.starts_with(['!', '/'])
                    || p.contains("..")
                    || p.contains(['[', ']', '{', '}', '\\'])
                    || !seen.insert(p)
                {
                    self.diagnostics
                        .push(format!("invalid or duplicate ignore: {p}"));
                    continue;
                }
                let matcher = glob_pattern(p)?;
                let mut found = false;
                for f in &self.files {
                    if f != name && matcher.is_match(f) {
                        self.ignored.insert(f.clone());
                        found = true;
                    }
                }
                if !found {
                    self.diagnostics.push(format!("stale ignore: {p}"))
                }
            }
        }
        Ok(filters)
    }
    fn directive(&mut self, f: &str, text: &str, source: &str, start: usize) {
        if text.split_whitespace().next() == Some("unused-check:ignore-file") {
            self.directives.push((
                f.into(),
                1 + source[..start].bytes().filter(|b| *b == b'\n').count(),
                text.trim()["unused-check:ignore-file".len()..]
                    .trim()
                    .to_string(),
            ));
            self.ignored.insert(f.into());
        }
    }
    // CSS のコメントや文字列内の見かけの参照は除く。@import url(...) も通常の URL として拾う。
    fn css_refs(text: &str) -> impl Iterator<Item = &str> {
        static REF: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
            Regex::new(
                r#"(?is)/\*.*?\*/|(?:\burl\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)')|\burl\(\s*([^"'\s)]+)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"#
            ).unwrap()
        });
        // 閉じ引用符まで消費し、次の参照を文字列の一部と誤認しない。
        REF.captures_iter(text)
            .filter_map(|c| c.iter().skip(1).flatten().next().map(|m| m.as_str()))
    }

    // SVG を画像として表示する場合、外部ファイルの取得は制限され得る。
    // ソース上の参照として保護し、実際に通信したとは判定しない。
    fn svg_link(&mut self, f: &str, node: roxmltree::Node<'_, '_>, url: &str, kind: &str) -> bool {
        if self.connect(f, f, url, kind) {
            let line = node.document().text_pos_at(node.range().start).row as usize;
            self.references
                .insert((f.into(), line, "svg-display-dependent", url.into()));
            return true;
        }
        false
    }

    // XML を実行せずに直接参照を記録する。未知の要素があっても既知の辺は残す。
    fn svg(&mut self, f: &str, text: &str) {
        use std::sync::LazyLock;
        static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^(?:\./)?[a-zA-Z0-9_-]+\.(?:svg|png|webp)(?:#[\w-]+)?$").unwrap()
        });
        let options = roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: 50_000,
            ..Default::default()
        };
        let Ok(doc) = roxmltree::Document::parse_with_options(text, options) else {
            return;
        };
        let mut simple = doc.root_element().tag_name().name() == "svg" && !text.contains("<!");
        for node in doc.descendants() {
            if node.is_comment() {
                self.directive(f, node.text().unwrap_or_default(), text, node.range().start);
            }
            if node.is_pi() || node.is_text() && !node.text().unwrap_or_default().trim().is_empty()
            {
                simple = false;
            }
            if !node.is_element() {
                continue;
            }
            let tag = node.tag_name();
            simple &= matches!(tag.namespace(), None | Some("http://www.w3.org/2000/svg"))
                && matches!(
                    tag.name(),
                    "svg"
                        | "g"
                        | "path"
                        | "circle"
                        | "rect"
                        | "ellipse"
                        | "line"
                        | "polygon"
                        | "polyline"
                        | "use"
                        | "image"
                );
            if tag.name() == "style" {
                let css: String = node
                    .children()
                    .filter(|n| n.is_text())
                    .filter_map(|n| n.text())
                    .collect();
                for url in Self::css_refs(&css) {
                    self.svg_link(f, node, url, "SVG style");
                }
            }
            for attr in node.attributes() {
                let value = attr.value().trim();
                if attr.name() == "href" {
                    if !value.starts_with('#') {
                        let found = self.svg_link(f, node, value, "SVG href");
                        simple &= found && LOCAL.is_match(value);
                    }
                    simple &= matches!(tag.name(), "use" | "image")
                        && matches!(
                            attr.namespace(),
                            None | Some("http://www.w3.org/1999/xlink")
                        );
                    continue;
                }
                for url in Self::css_refs(value) {
                    self.svg_link(f, node, url, "SVG url()");
                }
                simple &= attr.namespace().is_none()
                    && matches!(
                        attr.name(),
                        "id" | "viewBox"
                            | "width"
                            | "height"
                            | "x"
                            | "y"
                            | "x1"
                            | "x2"
                            | "y1"
                            | "y2"
                            | "cx"
                            | "cy"
                            | "rx"
                            | "ry"
                            | "r"
                            | "d"
                            | "points"
                            | "fill"
                            | "stroke"
                            | "stroke-width"
                            | "fill-rule"
                            | "opacity"
                    )
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b" ,.#%+-_".contains(&b));
            }
        }
        if simple {
            self.vite_simple.insert(f.into());
        }
    }

    fn asset(&mut self, f: &str, s: &str) -> Result<()> {
        if f.ends_with(".webmanifest") {
            let data: Value = serde_json::from_str(s)?;
            for icon in data["icons"].as_array().into_iter().flatten() {
                if let Some(path) = icon["src"].as_str() {
                    self.link(f, f, path, "manifest icon")
                }
            }
        } else {
            let html = f.ends_with(".html");
            if let Some(css) = &mut self.css {
                let facts = css.entry(f.into()).or_default();
                if html {
                    facts.html(s)
                } else {
                    facts.sheet(s, 1)
                }
            }
            let comments = Regex::new(if html {
                r"(?s)<!--(.*?)-->"
            } else {
                r"(?s)/\*(.*?)\*/"
            })?;
            for c in comments.captures_iter(s) {
                self.directive(f, &c[1], s, c.get(0).unwrap().start())
            }
            let clean = comments.replace_all(s, " ");
            if html
                && let Some(dir) = &self.public
                && self
                    .browser
                    .as_ref()
                    .is_some_and(|prefix| f.starts_with(prefix))
            {
                for name in proof::implicit_icons(&clean)? {
                    let path = format!("{dir}/{name}");
                    if self.files.contains(&path) {
                        self.edges.insert((
                            f.into(),
                            path,
                            format!("browser fallback /{name} via {dir}"),
                        ));
                    }
                }
            }
            if html {
                for (url, _) in proof::html_references(&clean) {
                    self.link(f, f, url, "HTML");
                }
            } else {
                for url in Self::css_refs(&clean) {
                    self.link(f, f, url, "CSS");
                }
            }
        }
        Ok(())
    }
    fn module(&mut self, f: &str, s: &str, ci_mode: bool) -> Result<()> {
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, s, SourceType::from_path(f)?)
            .with_options(ParseOptions {
                build_module_record: true,
                ..Default::default()
            })
            .parse();
        if parsed.fatal_error || !parsed.diagnostics.is_empty() {
            return Err(format!("parse failed: {f}").into());
        }
        for comment in &parsed.program.comments {
            self.directive(
                f,
                comment.content_span().source_text(s),
                s,
                comment.content_span().start as usize,
            )
        }
        let record = parsed.module_record.ok_or("missing module record")?;
        if !ci::static_only(&parsed.program, s)
            || record.requested_modules.keys().any(|spec| {
                let s = spec.as_str();
                !s.starts_with("./") || !script(s) || s.contains(['%', '?', '#', '\\'])
            })
        {
            self.opaque.insert(f.into());
        }
        if ci_mode || self.usage.is_some() {
            self.ci_lines.insert(
                f.into(),
                s.match_indices('\n').map(|(pos, _)| pos).collect(),
            );
        }
        let mut targets = BTreeMap::new();
        for (spec, requests) in &record.requested_modules {
            let mode = if requests.iter().all(|r| r.is_type) {
                "types"
            } else {
                "import"
            };
            if let Some(dest) = self.request(f, spec.as_str(), mode, "module") {
                targets.insert(spec.to_string(), dest);
            } else if ci_mode
                && let Some(first) = requests.first()
                && self.missing.contains(&(f.into(), spec.to_string()))
            {
                self.missing_lines.insert(
                    (f.into(), spec.to_string()),
                    self.ci_lines[f].partition_point(|n| *n < first.span.start as usize) + 1,
                );
            }
        }
        let semantic = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program)
            .semantic;
        if let Some(locals) = &mut self.locals {
            locals.collect(f, s, &semantic, &record);
        }
        if ci_mode
            && f.starts_with("src/")
            && record.requested_modules.keys().all(|spec| {
                let path = spec.as_str();
                matches!(path, "react" | "react-dom/client")
                    || (path.starts_with("./")
                        && !path.contains(['?', '#', '%', '\\'])
                        && targets.contains_key(path))
            })
            && ci::vite::simple(&semantic, s)
        {
            self.vite_simple.insert(f.into());
            ci::vite::leaf_symbols(self, f, &semantic, s);
        }
        if is_vite(f) {
            self.vite_aliases(f, &semantic);
            if ci_mode
                && ci::vite::react_config(f)
                && self
                    .files
                    .iter()
                    .any(|p| p.ends_with(".tsx") || p.ends_with(".jsx"))
            {
                self.evidence
                    .insert((f.into(), "react".into(), "Vite React JSX runtime"));
            }
        }
        if ci_mode || self.usage.is_some() {
            for entry in &record.import_entries {
                if let Some(info) = &mut self.usage
                    && let Some(dest) = targets.get(entry.module_request.name.as_str())
                    && let oxc_syntax::module_record::ImportImportName::Name(n) = &entry.import_name
                    && let Some(sym) = semantic
                        .scoping()
                        .get_root_binding(entry.local_name.name.as_str().into())
                    && semantic.symbol_references(sym).any(|r| {
                        !matches!(
                            semantic.nodes().parent_kind(r.node_id()),
                            AstKind::ExportSpecifier(_)
                        )
                    })
                {
                    let line = self.ci_lines[f]
                        .partition_point(|p| *p < entry.statement_span.start as usize)
                        + 1;
                    info.named
                        .entry((dest.clone(), n.name.to_string()))
                        .or_default()
                        .insert((f.to_string(), line));
                }
                let key = (f.to_string(), entry.module_request.name.to_string());
                if self.missing.contains(&key)
                    && !entry.is_type
                    && let oxc_syntax::module_record::ImportImportName::Name(n) = &entry.import_name
                {
                    self.requested_names
                        .entry(key)
                        .or_default()
                        .insert(n.name.to_string());
                }
            }
            for e in &record.local_export_entries {
                if let Some(local) = e.local_name.name()
                    && let Some(sym) = semantic.scoping().get_root_binding(local.as_str().into())
                {
                    if let Some(info) = &mut self.usage
                        && let oxc_syntax::module_record::ExportExportName::Name(n) = &e.export_name
                        && n.name == local
                    {
                        info.direct.insert((f.into(), local.to_string()));
                    }
                    for r in semantic.symbol_references(sym) {
                        if !matches!(
                            semantic.nodes().parent_kind(r.node_id()),
                            AstKind::ExportSpecifier(_)
                        ) {
                            let pos = semantic.nodes().kind(r.node_id()).span().start as usize;
                            let line = self.ci_lines[f].partition_point(|n| *n < pos) + 1;
                            self.local_use
                                .entry((f.into(), local.to_string()))
                                .or_default()
                                .insert(line);
                        }
                    }
                }
            }
        }
        let mut facts = super::modules::Facts::collect(f, &record, &semantic, &targets);
        let constant = |id: &oxc_ast::ast::IdentifierReference| {
            let scope = semantic.scoping();
            if let Some(symbol) = id
                .reference_id
                .get()
                .and_then(|r| scope.get_reference(r).symbol_id())
                && let decl = scope.symbol_declaration(symbol)
                && let AstKind::VariableDeclaration(d) = semantic.nodes().parent_kind(decl)
                && d.kind.is_const()
                && let AstKind::VariableDeclarator(v) = semantic.nodes().kind(decl)
                && v.id.span().source_text(s) == id.name.as_str()
                && let Some(Expression::StringLiteral(l)) = &v.init
                && let Some(path) = l.value.as_str()
            {
                Some(path)
            } else {
                None
            }
        };
        let mut styles = css::Facts::default();
        let style_line = self.css.as_ref().map(|_| css::lines(s, 1));
        if let Some(at) = &style_line {
            for (spec, requests) in &record.requested_modules {
                let path = spec.as_str();
                if (path.ends_with(".css") && !targets.contains_key(path)
                    || path.ends_with(".scss")
                    || path.ends_with(".sass")
                    || path.ends_with(".less"))
                    && let Some(request) = requests.iter().find(|r| !r.is_type)
                {
                    styles.external_style(at(request.span.start as usize));
                }
            }
        }
        for node in semantic.nodes().iter() {
            let span = node.kind().span();
            let line = || {
                1 + s.as_bytes()[..span.start as usize]
                    .iter()
                    .filter(|&&b| b == b'\n')
                    .count()
            };
            if let Some(at) = &style_line
                && matches!(
                    node.kind(),
                    AstKind::JSXAttribute(_)
                        | AstKind::StaticMemberExpression(_)
                        | AstKind::JSXOpeningElement(_)
                        | AstKind::ExportDeclaration(_)
                        | AstKind::CallExpression(_)
                        | AstKind::AssignmentExpression(_)
                )
                && !styles.typed_class(node.kind(), &semantic, &targets, at(span.start as usize))
            {
                styles.node(node.kind(), s, &semantic, || at(span.start as usize));
            }
            if let Some(at) = &style_line
                && let AstKind::JSXSpreadAttribute(spread) = node.kind()
                && !css::closed_props(
                    semantic.nodes().parent_kind(spread.node_id.get()),
                    &semantic,
                    s,
                )
            {
                styles.spread(&spread.argument, &semantic, at(span.start as usize));
            }
            let warn = |graph: &mut Self, reason: &str| {
                graph
                    .warnings
                    .push((f.into(), line(), format!("dynamic {reason}")));
            };
            match node.kind() {
                AstKind::NewExpression(n)
                    if self.cloudflare && n.callee.span().source_text(s) == "Miniflare" =>
                {
                    for (path, class) in super::modules::worker_bindings(&semantic, n, s) {
                        if let Some(entry) = self.resolver.resolve(f, &path) {
                            self.edges.insert((
                                f.into(),
                                entry.clone(),
                                format!("Miniflare class {class}"),
                            ));
                            facts.references.insert((entry, class));
                        }
                    }
                }
                AstKind::ImportExpression(i) => {
                    if let Expression::StringLiteral(l) = &i.source {
                        if let Some(spec) = l.value.as_str() {
                            self.request(f, spec, "import", "import()");
                        }
                    } else {
                        if let Expression::Identifier(id) = &i.source
                            && let Some(path) =
                                constant(id).or_else(|| proof::const_string(&semantic, id))
                            && path.starts_with(['.', '/'])
                        {
                            let connected = self.connect(f, f, path, "const import()");
                            // 実際に追跡できるコードだけを CSS の到達グラフに委ねる。
                            if !connected || !script(path) || path.contains(['?', '#']) {
                                styles.generated(line());
                            }
                            if !connected {
                                self.warnings.push((
                                    f.into(),
                                    line(),
                                    "untracked module target".into(),
                                ));
                            }
                        } else {
                            styles.generated(line());
                            if let Expression::TemplateLiteral(t) = &i.source
                                && let Some(h) = proof::Hint::new(
                                    f,
                                    line(),
                                    "module",
                                    t,
                                    f.rsplit_once('/').map_or("", |(d, _)| d),
                                )
                            {
                                self.hints.insert(h);
                            }
                            warn(self, "import")
                        }
                    }
                }
                AstKind::NewExpression(n) if matches!(&n.callee,Expression::Identifier(id) if id.name=="URL" && semantic.is_reference_to_global_variable(id)) =>
                {
                    if n.arguments.len() == 1
                        && !matches!(n.arguments.first(), Some(Argument::SpreadElement(_)))
                    {
                        continue;
                    }
                    if let Some(Argument::StringLiteral(l)) = n.arguments.first() {
                        if n.arguments
                            .get(1)
                            .is_some_and(|v| v.span().source_text(s) == "import.meta.url")
                        {
                            self.link(f, f, l.value.as_str().unwrap_or_default(), "URL")
                        }
                    } else {
                        if let Some(Argument::Identifier(id)) = n.arguments.first()
                            && n.arguments
                                .get(1)
                                .is_some_and(|v| v.span().source_text(s) == "import.meta.url")
                            && let Some(path) = constant(id)
                            && local_path(path)
                            && self.connect(f, f, path, "URL const")
                        {
                            self.references
                                .insert((f.into(), line(), "module-url", path.into()));
                            continue;
                        }
                        if let Some(Argument::TemplateLiteral(t)) = n.arguments.first()
                            && n.arguments
                                .get(1)
                                .is_some_and(|v| v.span().source_text(s) == "import.meta.url")
                            && let Some(h) = proof::Hint::new(
                                f,
                                line(),
                                "module",
                                t,
                                f.rsplit_once('/').map_or("", |(d, _)| d),
                            )
                        {
                            self.hints.insert(h);
                        }
                        warn(self, "URL")
                    }
                }
                AstKind::CallExpression(c) => {
                    let arg = c.arguments.first();
                    let callee = c.callee.span().source_text(s);
                    if let Expression::StaticMemberExpression(m) = &c.callee
                        && m.property.name == "resolve"
                        && super::modules::created_require(&semantic, &m.object)
                        && let Some(Argument::StringLiteral(l)) = arg
                        && let Some(spec) = l.value.as_str()
                        && !spec.starts_with(['.', '/'])
                    {
                        self.evidence.insert((
                            f.into(),
                            spec.split('/')
                                .take(if spec.starts_with('@') { 2 } else { 1 })
                                .collect::<Vec<_>>()
                                .join("/"),
                            "createRequire.resolve",
                        ));
                    }
                    if let Some(paths) = super::finite::helper(&semantic, c) {
                        for path in paths {
                            self.link(
                                f,
                                "package.json",
                                &path,
                                &format!("literal map helper at line {}", line()),
                            );
                        }
                    }
                    if let Expression::StaticMemberExpression(member) = &c.callee
                        && member.property.name == "resolve"
                        && matches!(&member.object, Expression::ImportMeta(_))
                        && c.arguments.len() == 1
                        && let Some(Argument::StringLiteral(l)) = arg
                        && let Some(spec) = l.value.as_str()
                    {
                        self.request(f, spec, "import", "import.meta.resolve");
                    }
                    if callee == "import.meta.glob" {
                        if let Some(Argument::StringLiteral(l)) = arg
                            && let Some(pattern) = l.value.as_str()
                            && self.vite_glob(f, pattern)?
                        {
                            continue;
                        }
                        warn(self, "Vite glob");
                    }
                    if callee == "navigator.serviceWorker.register" {
                        if let Some(Argument::StringLiteral(l)) = arg {
                            self.link(
                                f,
                                "index.html",
                                l.value.as_str().unwrap_or_default(),
                                "service worker",
                            )
                        } else {
                            warn(self, "service worker")
                        }
                    }
                    let Expression::Identifier(id) = &c.callee else {
                        continue;
                    };
                    if id.name == "require" && semantic.is_reference_to_global_variable(id) {
                        if let Some(Argument::StringLiteral(l)) = arg {
                            if let Some(spec) = l.value.as_str() {
                                self.request(f, spec, "require", "require");
                            }
                        } else {
                            warn(self, "require")
                        }
                    }
                    // Only follow fs bindings imported from Node, including aliases.
                    let scope = semantic.scoping();
                    let Some(symbol) = id
                        .reference_id
                        .get()
                        .and_then(|r| scope.get_reference(r).symbol_id())
                    else {
                        continue;
                    };
                    let decl = scope.symbol_declaration(symbol);
                    let AstKind::ImportSpecifier(binding) = semantic.nodes().kind(decl) else {
                        continue;
                    };
                    let AstKind::ImportDeclaration(import) = semantic.nodes().parent_kind(decl)
                    else {
                        continue;
                    };
                    if matches!(
                        import.source.value.as_str(),
                        Some("node:child_process" | "child_process")
                    ) && matches!(
                        binding.imported.name().as_str(),
                        "execFileSync" | "execFile" | "spawn" | "spawnSync"
                    ) {
                        for path in proof::node_scripts(&semantic, c, s) {
                            // Node の明示パスには TS の拡張子補完や Vite alias を適用しない。
                            let base = f.rsplit_once('/').map_or("", |(dir, _)| dir);
                            if let Some(target) = relative_output(base, &path)
                                && self.files.contains(&target)
                            {
                                self.edges
                                    .insert((f.into(), target, "Node child process".into()));
                            }
                        }
                        if let Some(Argument::StringLiteral(l)) = arg
                            && let Some(name) = l.value.as_str()
                            && !name.contains(['/', '\\'])
                            && !matches!(
                                name,
                                "node"
                                    | "git"
                                    | "sha256sum"
                                    | "npm"
                                    | "pnpm"
                                    | "npx"
                                    | "sh"
                                    | "bash"
                            )
                            && !["dependencies", "devDependencies", "optionalDependencies"]
                                .iter()
                                .any(|group| {
                                    self.manifests[self.owner(f)][group].get(name).is_some()
                                })
                        {
                            facts.binaries.insert(name.to_string());
                        }
                    }
                    if !matches!(
                        import.source.value.as_str().unwrap_or_default(),
                        "fs" | "node:fs" | "node:fs/promises" | "fs/promises"
                    ) {
                        continue;
                    }
                    let op = binding.imported.span().source_text(s);
                    if matches!(op, "readFileSync" | "readFile" | "copyFileSync") {
                        if !import.import_kind.is_type()
                            && !binding.import_kind.is_type()
                            && (op == "readFile"
                                || matches!(import.source.value.as_str(), Some("fs" | "node:fs")))
                            && let Some(name) = arg.and_then(proof::dependency_asset)
                        {
                            self.evidence
                                .insert((f.into(), name.into(), "node_modules asset"));
                        }
                        if arg
                            .and_then(Argument::as_expression)
                            .is_some_and(|e| proof::temporary(&semantic, e, 12))
                        {
                            self.references
                                .insert((f.into(), line(), "mkdtemp", op.into()));
                        } else if let Some(Argument::StringLiteral(l)) = arg {
                            self.link(f, "package.json", l.value.as_str().unwrap_or_default(), op)
                        } else if let Some(Argument::Identifier(id)) = arg
                            && let Some(path) = constant(id)
                            && let Some(target) = relative_output(
                                self.owner(f).trim_end_matches("package.json"),
                                path,
                            )
                        {
                            if self.files.contains(&target) {
                                self.edges.insert((f.into(), target, op.into()));
                            } else {
                                self.untracked_reads.insert((f.into(), line(), target));
                                self.warnings.push((
                                    f.into(),
                                    line(),
                                    "untracked read target".into(),
                                ));
                            }
                        } else if let Some(Argument::NewExpression(url)) = arg
                            && matches!(&url.callee,Expression::Identifier(id) if id.name=="URL" && semantic.is_reference_to_global_variable(id))
                            && let Some(Argument::StringLiteral(l)) = url.arguments.first()
                            && url
                                .arguments
                                .get(1)
                                .is_some_and(|v| v.span().source_text(s) == "import.meta.url")
                            && let Some(path) = l.value.as_str()
                            && self.connect(f, f, path, op)
                        {
                            // The path is relative to this module.
                        } else {
                            let paths = super::finite::paths(&semantic, c);
                            if !paths.is_some_and(|paths| {
                                paths.iter().all(|path| self.files.contains(path))
                                    && paths.iter().all(|path| {
                                        self.connect(
                                            f,
                                            "package.json",
                                            path,
                                            &format!("literal rows {op} at line {}", line()),
                                        )
                                    })
                            }) {
                                if let Some(Argument::TemplateLiteral(t)) = arg
                                    && let Some(h) = proof::Hint::new(
                                        f,
                                        line(),
                                        "read",
                                        t,
                                        self.owner(f)
                                            .trim_end_matches("package.json")
                                            .trim_end_matches('/'),
                                    )
                                {
                                    self.hints.insert(h);
                                }
                                warn(self, op)
                            }
                        }
                    }
                    if op == "writeFileSync"
                        && c.arguments.len() >= 2
                        && let Some(Argument::StringLiteral(out)) = arg
                        && let Some(path) = out.value.as_str()
                        && let Some(target) =
                            relative_output(self.owner(f).trim_end_matches("package.json"), path)
                    {
                        if let Some(info) = &mut self.usage
                            && self.worker.as_ref() == Some(&target)
                            && matches!(
                                semantic.nodes().parent_kind(c.node_id.get()),
                                AstKind::ExpressionStatement(_)
                            )
                            && matches!(
                                semantic.nodes().ancestor_kinds(c.node_id.get()).nth(1),
                                Some(AstKind::Program(_))
                            )
                            && let Some(Argument::TemplateLiteral(body)) = c.arguments.get(1)
                            && let Some(first) = body.quasis.first()
                            && let Some(spec) = capture(
                                &first.value.raw,
                                r#"^\s*import\s+(?:[a-zA-Z_$][\w$]*|\{[^}]*\})\s+from\s*["'](\.[^"']+)["']"#,
                            )
                            && let Some(dest) = self.resolver.resolve(&target, spec)
                        {
                            info.workers.insert((f.into(), dest));
                        }
                        // 同一行に複数回書き込む場合、どの宣言が残るかは推定しない。
                        let name = if ci_mode
                            && c.arguments.len() == 2
                            && matches!(import.source.value.as_str(), Some("fs" | "node:fs"))
                        {
                            proof::map_export(&semantic, &c.arguments[1])
                        } else {
                            None
                        };
                        self.writes
                            .entry((target, f.into(), line()))
                            .and_modify(|x| *x = None)
                            .or_insert(name);
                    }
                    if op == "writeFileSync"
                        && let Some(Argument::StringLiteral(out)) = arg
                        && self.worker.as_deref()
                            == Some(
                                out.value
                                    .as_str()
                                    .unwrap_or_default()
                                    .trim_start_matches("./"),
                            )
                        && let Some(Argument::TemplateLiteral(body)) = c.arguments.get(1)
                        && let Some(first) = body.quasis.first()
                        && let Some(spec) = capture(
                            &first.value.raw,
                            r#"^\s*import\s*\{[^}]*\}\s*from\s*["'](\.[^"']+)["']"#,
                        )
                    {
                        self.link(
                            f,
                            out.value.as_str().unwrap_or_default(),
                            spec,
                            &format!(
                                "generated Worker {}",
                                out.value.as_str().unwrap_or_default()
                            ),
                        );
                    }
                }
                AstKind::ExportDeclaration(e) => {
                    if let oxc_ast::ast::Declaration::VariableDeclaration(d) = &e.declaration
                        && d.kind.is_const()
                    {
                        for v in &d.declarations {
                            if let oxc_ast::ast::BindingPattern::BindingIdentifier(id) = &v.id
                                && let Some(Expression::StringLiteral(l)) = &v.init
                                && l.value.as_str().is_some_and(proof::web)
                            {
                                self.web_exports.insert((f.into(), id.name.to_string()));
                            }
                        }
                    }
                }
                AstKind::AssignmentExpression(a) => {
                    if let Some((_, attr @ ("src" | "href"))) =
                        a.left.span().source_text(s).rsplit_once('.')
                    {
                        if let Expression::StringLiteral(l) = &a.right {
                            self.link(f, "index.html", l.value.as_str().unwrap_or_default(), "DOM")
                        } else {
                            if proof::object_url(&semantic, &a.right) {
                                self.references.insert((
                                    f.into(),
                                    line(),
                                    "object-url",
                                    attr.into(),
                                ));
                                continue;
                            }
                            warn(self, &format!("DOM {attr}"))
                        }
                    }
                }
                AstKind::JSXAttribute(a) => {
                    let attr = a.name.span().source_text(s);
                    if matches!(attr, "src" | "href")
                        && let Some(v) = &a.value
                    {
                        let text = v.span().source_text(s);
                        if text.starts_with('{') {
                            if let JSXAttributeValue::ExpressionContainer(c) = v {
                                // ルートからの固定パスを実際に解決できた場合だけ使用済みにする。
                                if let JSXExpression::Identifier(id) = &c.expression
                                    && let Some(path) = proof::const_string(&semantic, id)
                                    && path.starts_with('/')
                                    && self.connect(f, "index.html", path, "const JSX")
                                {
                                    continue;
                                }
                                if let JSXExpression::TemplateLiteral(t) = &c.expression
                                    && let Some(kind) = proof::template(t)
                                {
                                    self.references
                                        .insert((f.into(), line(), kind, attr.into()));
                                    continue;
                                }
                                if let JSXExpression::TemplateLiteral(t) = &c.expression
                                    && let Some(dir) = &self.public
                                    && let Some(h) = proof::Hint::new(f, line(), "jsx", t, dir)
                                {
                                    self.hints.insert(h);
                                }
                                if let JSXExpression::Identifier(id) = &c.expression
                                    && let Some(request) = proof::imported(&semantic, id, &targets)
                                {
                                    self.pending_web.push((
                                        f.into(),
                                        line(),
                                        format!("dynamic JSX {attr}"),
                                        request,
                                    ));
                                    continue;
                                }
                            }
                            // 同名の引数と混同しないよう、画像の既定インポートに束縛された識別子だけを認める。
                            let scope = semantic.scoping();
                            if let JSXAttributeValue::ExpressionContainer(c) = v
                                && let JSXExpression::Identifier(id) = &c.expression
                                && let Some(sym) = id
                                    .reference_id
                                    .get()
                                    .and_then(|r| scope.get_reference(r).symbol_id())
                                && let decl = scope.symbol_declaration(sym)
                                && matches!(
                                    semantic.nodes().kind(decl),
                                    AstKind::ImportDefaultSpecifier(_)
                                )
                                && let AstKind::ImportDeclaration(import) =
                                    semantic.nodes().parent_kind(decl)
                                && !import.import_kind.is_type()
                                && let Some(spec) = import.source.value.as_str()
                                && let Some(path) = targets.get(spec)
                                && (ci::vite::image(path) && !spec.contains(['?', '#'])
                                    || (spec.starts_with('.')
                                        && path.ends_with(".svg")
                                        && matches!(
                                            spec.split_once('?').map(|(_, q)| q),
                                            None | Some("inline" | "url")
                                        )
                                        && !spec.contains('#')
                                        && self.files.iter().any(|p| is_vite(p))))
                            {
                                self.references.insert((
                                    f.into(),
                                    line(),
                                    "asset-import",
                                    path.clone(),
                                ));
                                continue;
                            }
                            warn(self, &format!("JSX {attr}"))
                        } else {
                            self.link(f, "index.html", text.trim_matches(['"', '\'']), "JSX")
                        }
                    }
                }
                _ => {}
            }
        }
        if let Some(css) = &mut self.css {
            css.insert(f.into(), styles);
        }
        self.modules.insert(f.to_string(), facts);
        Ok(())
    }
}

pub fn run(files: HashSet<String>, args: &[String]) -> Result<bool> {
    if args
        .iter()
        .any(|a| a == "--autofix" || a.starts_with("--fix-exports="))
        && ["CI", "GITHUB_ACTIONS"]
            .iter()
            .any(|key| std::env::var_os(key).is_some())
    {
        return Err("autofix disabled in CI".into());
    }
    let mode = match args {
        [a] if a == "--preview" => Some(fix::Mode::Preview),
        [a] if a == "--autofix" => Some(fix::Mode::Apply),
        _ => None,
    };
    if mode.is_some() {
        if !fix::clean(&files)? {
            println!(
                "{}",
                json!({"applied":false,"changes":[],"skipped":"dirty working tree"})
            );
            return Ok(false);
        }
        return analyze(files, &["--ci".into()], mode);
    }
    // 削除をステージせずに再検査できるよう、Git が作業ツリーで削除と認識した
    // ソースと資材だけを除く。修正時の照合にはインデックス全体を残す。
    let mut files = files;
    if !args
        .iter()
        .any(|a| a.starts_with("--fix-exports=") || a.starts_with("--preview-exports="))
    {
        let out = std::process::Command::new("git")
            .args(["ls-files", "--deleted", "-z", "--", "src/"])
            .output()?;
        if !out.status.success() {
            return Err("cannot check deleted sources".into());
        }
        for path in String::from_utf8(out.stdout)?.split_terminator('\0') {
            if (script(path) || fix::asset(path))
                && fs::symlink_metadata(path)
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                files.remove(path);
            }
        }
    }
    analyze(files, args, None)
}

fn analyze(files: HashSet<String>, args: &[String], mode: Option<fix::Mode>) -> Result<bool> {
    let fix = args.first().and_then(|a| {
        a.strip_prefix("--preview-exports=")
            .map(|p| (p, false))
            .or_else(|| a.strip_prefix("--fix-exports=").map(|p| (p, true)))
    });
    if fix.is_some() && args.len() != 1 {
        return Err("export fix requires an exclusive project option".into());
    }
    let args = if fix.is_some() { &args[..0] } else { args };
    let files_only = args.iter().any(|a| a == "--files");
    if files_only && args.iter().filter(|a| *a == "--files").count() > 1 {
        return Err("duplicate --files".into());
    }
    let ci_mode = files_only || args.iter().any(|a| a == "--ci");
    let markdown = args.iter().any(|a| a == "--format=markdown");
    if args.iter().filter(|a| a.starts_with("--format=")).count() > 1
        || args
            .iter()
            .any(|a| a.starts_with("--format=") && !ci_mode || ci_mode && a == "--strict-dynamic")
    {
        return Err("use --project --ci [--format=json|markdown] without --strict-dynamic".into());
    }
    let conditions: Vec<_> = args
        .iter()
        .filter_map(|arg| arg.strip_prefix("--condition="))
        .collect();
    if conditions
        .iter()
        .any(|c| c.is_empty() || matches!(*c, "require" | "import" | "types" | "default"))
    {
        return Err("expected a custom package condition".into());
    }
    if args.iter().any(|a| {
        if a.starts_with("--condition=") {
            return false;
        }
        !matches!(
            a.as_str(),
            "--ci"
                | "--usage"
                | "--locals"
                | "--css"
                | "--files"
                | "--format=json"
                | "--format=markdown"
                | "--strict-dynamic"
                | "--verify-outputs"
                | "--no-cloudflare"
                | "--no-actions"
        )
    }) {
        return Err("unknown project option".into());
    }
    let usage = args.iter().any(|a| a == "--usage");
    let css = args.iter().any(|a| a == "--css");
    let locals = args.iter().any(|a| a == "--locals");
    if (usage || css || locals) && ci_mode {
        return Err(
            "--locals, --usage or --css is a read-only project report, incompatible with --ci or --files"
                .into(),
        );
    }
    let mut g = Graph {
        // 修正案とその再検査は従来のファイル・export の範囲だけを使う。
        css: (mode.is_none()
            && fix.is_none()
            && (css || files.iter().any(|f| f.ends_with(".html"))))
        .then(BTreeMap::new),
        usage: usage.then(usage::Evidence::default),
        locals: (mode.is_none() && fix.is_none()).then(locals::Report::default),
        hints: BTreeSet::new(),
        references: BTreeSet::new(),
        web_exports: BTreeSet::new(),
        pending_web: vec![],
        local_use: BTreeMap::new(),
        ci_lines: BTreeMap::new(),
        missing_lines: BTreeMap::new(),
        directives: Vec::new(),
        vite_simple: BTreeSet::new(),
        vite_leaves: BTreeMap::new(),
        opaque: BTreeSet::new(),
        check_only: BTreeSet::new(),
        writes: BTreeMap::new(),
        requested_names: BTreeMap::new(),
        untracked_reads: BTreeSet::new(),
        evidence: BTreeSet::new(),
        cloudflare: !args.iter().any(|s| s == "--no-cloudflare"),
        modules: BTreeMap::new(),
        packages: BTreeMap::new(),
        npm_bins: BTreeMap::new(),
        aliases: BTreeMap::new(),
        subpaths: BTreeSet::new(),
        catalogs: Value::Null,
        resolver: Resolver::new(&Default::default()),
        files,
        public: Some("public".into()),
        browser: None,
        worker: None,
        roots: BTreeMap::new(),
        edges: BTreeSet::new(),
        imports: BTreeSet::new(),
        missing: BTreeSet::new(),
        git_ignored: BTreeSet::new(),
        manifests: BTreeMap::new(),
        warnings: Vec::new(),
        ignored: BTreeSet::new(),
        diagnostics: vec![],
    };
    g.workspace(&conditions)?;
    g.entries(g.cloudflare)?;
    g.commands(
        !args.iter().any(|s| s == "--no-actions"),
        mode.is_some() || fix.is_some(),
    )?;
    if !args.iter().any(|s| s == "--no-cloudflare")
        && g.worker.is_some()
        && let Some(dir) = g.public.clone()
    {
        for file in ["_headers", "_redirects"] {
            g.root(&format!("{dir}/{file}"), "Cloudflare static asset metadata");
        }
    }
    let mut definition_rules = Vec::new();
    let filters = if ci_mode {
        Vec::new()
    } else {
        g.ignores(&mut definition_rules)?
    };
    let mut candidates = BTreeSet::new();
    let mut paths: Vec<_> = g.files.iter().cloned().collect();
    paths.sort_by(|a, b| is_vite(b).cmp(&is_vite(a)).then_with(|| a.cmp(b)));
    for f in paths {
        let asset = f.ends_with(".css") || f.ends_with(".html") || f.ends_with(".webmanifest");
        if script(&f) {
            // 書き込み前の再解析では、変更候補のモジュールだけをメモリ上で置換する。
            match &mode {
                Some(fix::Mode::Trial(file, text)) if file == &f => g.module(&f, text, ci_mode)?,
                Some(fix::Mode::TrialBatch(edits)) if edits.contains_key(&f) => {
                    g.module(&f, &edits[&f], ci_mode)?
                }
                _ => g.module(&f, &read(&f)?, ci_mode)?,
            }
        }
        if f.ends_with(".svg") {
            g.svg(&f, &read(&f)?);
        }
        if asset {
            g.asset(&f, &read(&f)?)?
        }
        candidates.insert(f);
    }
    for (file, line, reason, request) in g.pending_web.drain(..) {
        if g.web_exports.contains(&request) {
            g.references.insert((
                file,
                line,
                "imported-http",
                format!("{}#{}", request.0, request.1),
            ));
        } else {
            g.warnings.push((file, line, reason));
        }
    }
    if ci_mode {
        g.ignored.clear();
    }
    for f in &g.ignored {
        g.roots
            .entry(f.clone())
            .or_insert_with(|| "explicit ignore".into());
    }
    if g.roots.is_empty() {
        return Err("no supported project entry".into());
    }
    let mut outgoing = BTreeMap::<_, Vec<_>>::new();
    for (from, to, _) in &g.edges {
        outgoing.entry(from).or_default().push(to);
    }
    // ファイル除外だけで入口になった経路はローカル宣言の検査に使わない。
    let (mut todo, ignored): (Vec<_>, Vec<_>) = g
        .roots
        .keys()
        .partition(|file| g.roots[*file] != "explicit ignore");
    let mut used = BTreeSet::new();
    let mut local_reach = None;
    for pass in 0..2 {
        while let Some(f) = todo.pop() {
            if used.insert(f)
                && let Some(next) = outgoing.get(f)
            {
                todo.extend(next)
            }
        }
        if pass == 0 && !ignored.is_empty() {
            local_reach = Some(used.clone());
            todo.extend(ignored.iter().copied());
        }
    }
    let local_used = local_reach.as_ref().unwrap_or(&used);
    // 理由付き除外は対象の診断だけを消す。依存先を新たに到達可能にしない。
    candidates.retain(|f| !used.contains(f) && !filters.iter().any(|r| r.is_match(f)));
    let edges: Vec<_> = g
        .edges
        .iter()
        .filter(|(f, _, _)| used.contains(f))
        .collect();
    g.warnings.sort();
    let (warnings, suppressed): (Vec<_>, Vec<_>) = g
        .warnings
        .iter()
        .filter(|(f, _, _)| used.contains(f))
        .partition(|(f, _, _)| !g.ignored.contains(f));
    // Evidence only. A reachable writer does not prove execution or ordering.
    let verify = args.iter().any(|arg| arg == "--verify-outputs");
    let mut possible_outputs = Vec::new();
    for (from, spec) in &g.missing {
        if !used.contains(from) || !spec.starts_with("./") && !spec.starts_with("../") {
            continue;
        }
        let dir = from.rsplit_once('/').map_or("", |(dir, _)| dir);
        let Some(path) = relative_output(dir, spec) else {
            continue;
        };
        for ((output, writer, line), name) in &g.writes {
            if used.contains(writer)
                && (output == &path
                    || output
                        .strip_prefix(&path)
                        .is_some_and(|suffix| EXT.contains(&suffix)))
            {
                let mut item = json!({"file":from,"specifier":spec,"output":output,"writer":writer,"line":line});
                if ci_mode {
                    if let Some(requested) = g.requested_names.get(&(from.clone(), spec.clone())) {
                        item["requestedNames"] = json!(requested);
                        if let Some(name) = name {
                            item["templateExport"] = json!(name);
                            item["namedImportsMatch"] = json!(requested.iter().all(|n| n == name));
                        }
                    }
                    item["writerEntry"] = json!(g.roots.get(writer));
                    // ルートの単純な直列コマンドだけ。呼び出し予定と実行済みを区別する。
                    if let Some(build) = g.manifests["package.json"]["scripts"]["build"].as_str()
                        && let Some(step) = proof::build_step(build, writer)
                    {
                        item["buildStep"] = json!(step);
                    }
                    item["importLine"] = json!(g.missing_lines.get(&(from.clone(), spec.clone())));
                }
                if verify {
                    match regular_file(output) {
                        Err(status) => item["status"] = json!(status),
                        Ok(info) => {
                            item["status"] = json!("present");
                            if let Ok(out_time) = info.modified()
                                && let Ok(src) = regular_file(writer)
                                && let Ok(src_time) = src.modified()
                            {
                                item["writerModifiedAfterOutput"] = json!(src_time > out_time);
                            }
                        }
                    }
                }
                possible_outputs.push(item);
            }
        }
    }
    let reads: Vec<_> = g
        .untracked_reads
        .iter()
        .filter(|(file, _, _)| used.contains(file))
        .map(|(file, line, path)| json!({"file":file,"line":line,"target":path}))
        .collect();
    g.git_ignored = workspace::ignored_imports(&g, &used);
    let (root_imports, workspaces) = g.import_reports(&used);
    let mut report = json!({"untrackedReads":reads,"possibleOutputs":possible_outputs,"workspaceImports":workspaces,"modules":super::modules::report(&g.modules,&used,&g.roots,&g.edges),"catalogs":g.catalogs,"staticImports":root_imports,"roots":g.roots,"edges":edges,"unused":candidates,"unresolved":warnings,"suppressed":suppressed,"diagnostics":g.diagnostics});
    let mut css_rows = BTreeSet::new();
    if let Some(facts) = &g.css {
        css::report(&g, facts, &used, css, &mut report, &mut css_rows);
    }
    if !ci_mode {
        let (local_rules, css_rules) = definition_rules
            .into_iter()
            .partition(|rule| rule.category.starts_with("local"));
        if let Some(info) = &g.locals {
            let bindings = info.findings(local_used);
            let mut active = bindings.keys().cloned().collect();
            let ignores = ci::ignores::apply_rules(local_rules, &mut active);
            if !ignores.is_empty() {
                report["localIgnores"] = json!(ignores)
            }
            if !active.is_empty() {
                report["localCandidates"] = Value::Array(
                    active
                        .iter()
                        .map(|key| {
                            let mut item = bindings[key].clone();
                            item["category"] = json!(key.1);
                            item["detail"] = json!(key.4);
                            item
                        })
                        .collect(),
                );
            }
        }
        let ignores = ci::ignores::apply_rules(css_rules, &mut css_rows);
        if !ignores.is_empty() {
            report["cssIgnores"] = json!(ignores);
        }
        if !css_rows.is_empty() {
            report["cssCandidates"]=Value::Array(css_rows.iter().map(|(_,category,file,line,name)|{
                json!({"category":category,"file":file,"line":line,"name":name})
            }).collect());
        }
    }
    if locals && let Some(info) = &g.locals {
        report["locals"] = info.report(local_used);
    }
    if let Some(info) = &g.usage {
        report["usage"] = info.report(&g, &used);
    }
    if !ci_mode && !g.hints.is_empty() {
        let mut evidence = BTreeMap::<_, Vec<_>>::new();
        for h in g
            .hints
            .iter()
            .filter(|h| used.contains(&h.file) && h.kind == "script")
        {
            for path in candidates.iter().filter(|p| h.matches(p)) {
                evidence
                    .entry(path)
                    .or_default()
                    .push(json!({"file":h.file,"line":h.line,"kind":h.kind}));
            }
        }
        if !evidence.is_empty() {
            report["possibleReferences"] = json!(evidence);
        }
    }
    if !g.git_ignored.is_empty() {
        report["gitIgnoredImports"] = json!(
            g.git_ignored
                .iter()
                .map(|(file, spec)| json!({"file":file,"specifier":spec}))
                .collect::<Vec<_>>()
        );
    }
    if let Some((target, apply)) = fix {
        return fix::run(&g, &used, &report, target, apply);
    }
    if ci_mode {
        return ci::report(&g, &used, &report, markdown, files_only, mode, css_rows);
    }
    println!("{report}");
    Ok(report.get("localCandidates").is_some()
        || !css_rows.is_empty()
        || !candidates.is_empty()
        || !g.diagnostics.is_empty()
        || (!warnings.is_empty() && args.iter().any(|a| a == "--strict-dynamic")))
}
