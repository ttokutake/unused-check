use super::{EXT, tracked::Resolver};
use oxc_allocator::Allocator;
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

struct Graph {
    evidence: BTreeSet<(String, String, &'static str)>,
    cloudflare: bool,
    modules: BTreeMap<String, super::modules::Facts>,
    packages: BTreeMap<String, String>,
    subpaths: BTreeSet<(String, String)>,
    catalogs: Value,
    files: HashSet<String>,
    resolver: Resolver,
    public: Option<String>,
    worker: Option<String>,
    roots: BTreeMap<String, String>,
    edges: BTreeSet<(String, String, String)>,
    imports: BTreeSet<(String, String)>,
    missing: BTreeSet<(String, String)>,
    manifest: Value,
    warnings: Vec<(String, usize, String)>,
    ignored: BTreeSet<String>,
    diagnostics: Vec<String>,
}
impl Graph {
    fn root(&mut self, f: &str, why: &str) {
        let f = f.trim_start_matches("./");
        if self.files.contains(f) {
            self.roots.insert(f.into(), why.into());
        }
    }
    fn link(&mut self, from: &str, base: &str, spec: &str, why: &str) {
        self.connect(from, base, spec, why);
    }
    fn connect(&mut self, from: &str, base: &str, spec: &str, why: &str) -> bool {
        let path = spec.split(['?', '#']).next().unwrap();
        if path.is_empty() || path.starts_with("//") || path.contains(':') {
            return false;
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
                Some(relative.into())
            } else {
                self.resolver.resolve(base, &format!("./{path}"))
            }
        });
        if let Some(target) = resolved.filter(|t| self.files.contains(t)) {
            self.edges.insert((from.into(), target, why.into()));
            true
        } else {
            false
        }
    }
    fn command_tools(&mut self, file: &str, command: &str) {
        let command = command
            .trim()
            .trim_start_matches("run: ")
            .trim_start_matches("pnpm exec ");
        let Some(tool) = command.split_whitespace().next() else {
            return;
        };
        let package = match tool {
            "tsc" | "tsserver" => "typescript",
            "quint" => "@informalsystems/quint",
            "biome" => "@biomejs/biome",
            "playwright" => "@playwright/test",
            "knip" | "vite" | "vitest" | "tsx" | "wrangler" => tool,
            _ => return,
        };
        self.evidence
            .insert((file.into(), package.into(), "script command"));
        if tool == "vitest"
            && command
                .split_whitespace()
                .any(|w| w == "--coverage" || w == "--coverage.enabled=true")
        {
            self.evidence
                .insert((file.into(), "@vitest/coverage-v8".into(), "Vitest coverage"));
        }
    }
    fn static_imports(&self, used: &BTreeSet<&String>) -> Value {
        let referenced: BTreeSet<_> = self
            .imports
            .iter()
            .filter(|(file, _)| used.contains(file))
            .map(|(_, name)| name)
            .collect();
        let mut declared = BTreeSet::new();
        let mut groups = BTreeMap::new();
        for group in [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ] {
            let names: BTreeSet<_> = self.manifest[group]
                .as_object()
                .into_iter()
                .flat_map(|o| o.keys())
                .collect();
            declared.extend(names.iter().copied());
            groups.insert(
                group,
                names.difference(&referenced).copied().collect::<Vec<_>>(),
            );
        }
        let optional: Vec<_> = referenced
            .iter()
            .filter(|name| {
                self.manifest["peerDependencies"]
                    .get(name.as_str())
                    .is_some()
                    && self.manifest["peerDependenciesMeta"][name.as_str()]["optional"] == true
            })
            .collect();
        let missing: Vec<_> = self
            .missing
            .iter()
            .filter(|(file, _)| used.contains(file))
            .collect();
        let subpaths: Vec<_> = self.manifest["imports"]
            .as_object()
            .into_iter()
            .flat_map(|o| o.iter())
            .filter(|(key, val)| {
                key.starts_with('#')
                    && !key.contains('*')
                    && val.as_str().is_some_and(local_path)
                    && !self
                        .subpaths
                        .iter()
                        .any(|(file, spec)| used.contains(file) && spec == *key)
            })
            .map(|(key, _)| key)
            .collect();
        let unlisted: Vec<_> = referenced.difference(&declared).collect();
        let evidence: Vec<_> = self
            .evidence
            .iter()
            .filter(|(file, name, _)| used.contains(file) && declared.contains(name))
            .collect();
        let mut candidates = groups.clone();
        candidates.retain(|group, _| matches!(*group, "dependencies" | "devDependencies"));
        for names in candidates.values_mut() {
            names.retain(|name| !evidence.iter().any(|(_, pkg, _)| pkg == *name));
        }
        json!({"evidence":evidence,"unusedDependencyCandidates":candidates,"subpaths":subpaths,"withoutStaticImport":groups,"unlisted":unlisted,"optionalPeerDependencies":optional,"unresolved":missing})
    }
    fn workspace(&mut self) -> Result<()> {
        let config = "pnpm-workspace.yaml";
        let yaml = if self.files.contains(config) {
            read(config)?
        } else {
            String::new()
        };
        let mut patterns: Vec<_> = self.manifest["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect();
        let mut catalogs = BTreeSet::new();
        let mut section = "";
        let mut namespace = "";
        // Only block sequences and scalar entries. Do not infer missing names from unsupported YAML.
        let mut complete = true;
        for line in yaml.lines() {
            let text = line.trim();
            if text.is_empty() || text.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if indent == 0 {
                section = text.trim_end_matches(':');
                namespace = "default";
                if text.starts_with("catalog") && !text.ends_with(':') {
                    complete = false
                }
                continue;
            }
            let clean = |v: &str| v.trim_matches(['\'', '"']).to_owned();
            match section {
                "packages" => {
                    if let Some(pattern) = text.strip_prefix("- ") {
                        patterns.push(clean(pattern))
                    }
                }
                "catalogs" if indent == 2 && text.ends_with(':') => {
                    namespace = text.trim_end_matches(':')
                }
                "catalog" | "catalogs" => {
                    if let Some((name, ver)) = text.split_once(':')
                        && !ver.trim().is_empty()
                        && indent == if section == "catalog" { 2 } else { 4 }
                    {
                        catalogs.insert(format!("{namespace}/{}", clean(name)));
                    } else {
                        complete = false
                    }
                }
                _ => {}
            }
        }
        let mut manifests = vec![self.manifest.clone()];
        let rules: Vec<_> = patterns
            .iter()
            .map(|pattern| glob_pattern(pattern.trim_start_matches('!')))
            .collect::<Result<_>>()?;
        for file in self
            .files
            .iter()
            .filter(|f| f.ends_with("/package.json"))
            .collect::<BTreeSet<_>>()
        {
            let dir = file.strip_suffix("/package.json").unwrap();
            let mut selected = false;
            for (p, rule) in patterns.iter().zip(&rules) {
                if rule.is_match(dir) {
                    selected = !p.starts_with('!')
                }
            }
            if !selected {
                continue;
            }
            self.roots.insert(file.clone(), "workspace manifest".into());
            let pkg: Value = serde_json::from_str(&read(file)?)?;
            let target = pkg["exports"]
                .as_str()
                .or_else(|| pkg["exports"]["."].as_str())
                .or_else(|| pkg["main"].as_str());
            if let Some(name) = pkg["name"].as_str()
                && let Some(path) = target.filter(|p| local_path(p))
                && let Some(dest) = self.resolver.resolve(file, path)
                && self.packages.insert(name.into(), dest).is_some()
            {
                return Err(format!("ambiguous workspace package {name}").into());
            }
            manifests.push(pkg);
        }
        let mut refs = BTreeSet::new();
        for manifest in manifests {
            for group in [
                "dependencies",
                "devDependencies",
                "peerDependencies",
                "optionalDependencies",
            ] {
                for (name, v) in manifest[group].as_object().into_iter().flatten() {
                    if let Some(ns) = v.as_str().and_then(|s| s.strip_prefix("catalog:")) {
                        refs.insert(format!(
                            "{}/{}",
                            if ns.is_empty() { "default" } else { ns },
                            name
                        ));
                    }
                }
            }
        }
        if complete {
            self.catalogs = json!({"catalog":catalogs.difference(&refs).collect::<Vec<_>>(),"catalogReferences":refs.difference(&catalogs).collect::<Vec<_>>()});
        }
        Ok(())
    }
    fn commands(&mut self, actions: bool) -> Result<()> {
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
                && (f.ends_with(".yml") || f.ends_with(".yaml"));
            if workflow {
                self.root(&f, "GitHub Actions workflow")
            }
            if workflow || f.ends_with(".md") {
                let text = read(&f)?;
                let mut fence = false;
                for line in comments.replace_all(&text, "").lines().map(str::trim) {
                    if !workflow {
                        if line.starts_with("```") {
                            fence = !fence;
                            continue;
                        }
                        if !fence {
                            for link in links.captures_iter(line) {
                                let path = link[1].split(['?', '#']).next().unwrap();
                                if !path.is_empty()
                                    && !path.starts_with("//")
                                    && !path.contains(':')
                                {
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
                    }
                    if !line.starts_with('#') {
                        if workflow {
                            self.command_tools(&f, line);
                        }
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
        self.root("index.html", "HTML entry");
        if self.files.contains("package.json") {
            let pkg: Value = serde_json::from_str(&read("package.json")?)?;
            self.manifest = pkg.clone();
            for v in [&pkg["main"], &pkg["bin"]]
                .into_iter()
                .chain(pkg["bin"].as_object().into_iter().flat_map(|o| o.values()))
            {
                if let Some(f) = v.as_str() {
                    self.root(f, "package.json main/bin")
                }
            }
            for cmd in pkg["scripts"]
                .as_object()
                .into_iter()
                .flat_map(|s| s.values())
                .filter_map(Value::as_str)
            {
                for part in cmd.split("&&") {
                    self.command_tools("package.json", part);
                    let mut words = part.split_whitespace();
                    match words.next() {
                        Some("tsc") => {
                            while let Some(flag) = words.next() {
                                if matches!(flag, "-p" | "--project")
                                    && let Some(dir) = words.next()
                                {
                                    let config = if dir.ends_with(".json") {
                                        dir.to_string()
                                    } else {
                                        format!("{dir}/tsconfig.json")
                                    };
                                    self.connect(
                                        "package.json",
                                        "package.json",
                                        &config,
                                        "TypeScript project",
                                    );
                                }
                            }
                        }
                        Some("quint") if words.next() == Some("run") => {
                            if let Some(model) = words.next() {
                                self.connect("package.json", "package.json", model, "Quint model");
                            }
                        }
                        Some("node" | "tsx") => {
                            if let Some(path) = words.find(|w| !w.starts_with('-'))
                                && script(path)
                            {
                                self.root(path, "package.json script")
                            }
                        }
                        Some("vitest") => {
                            let paths: Vec<_> = words
                                .take_while(|s| !s.starts_with('-'))
                                .filter(|w| *w != "run")
                                .collect();
                            self.tests(&paths, "package.json vitest");
                        }
                        Some("playwright") if words.next() == Some("test") => {
                            for f in ["playwright.config.ts", "playwright.config.js"] {
                                if self.files.contains(f) {
                                    self.root(f, "package.json playwright");
                                    let config = read(f)?;
                                    if let Some(dir) =
                                        capture(&config, r#"\btestDir\s*:\s*["']([^"']+)["']"#)
                                    {
                                        self.tests(&[dir], "Playwright testDir")
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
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
    fn tests(&mut self, paths: &[&str], why: &str) {
        for f in &self.files {
            let stem = Path::new(f)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if script(f)
                && (stem.ends_with(".test") || stem.ends_with(".spec"))
                && (paths.is_empty()
                    || paths.iter().any(|d| {
                        let dir = d.trim_start_matches("./").trim_end_matches('/');
                        f == dir || f.starts_with(&format!("{dir}/"))
                    }))
            {
                self.roots.insert(f.clone(), why.into());
            }
        }
    }
    fn ignores(&mut self) -> Result<()> {
        let name = ".unused-check-ignore";
        if self.files.contains(name) {
            let mut seen = HashSet::new();
            let rules = read(name)?;
            for p in rules
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.starts_with('#'))
            {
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
        Ok(())
    }
    fn directive(&mut self, f: &str, text: &str) {
        if text.split_whitespace().next() == Some("unused-check:ignore-file") {
            self.ignored.insert(f.into());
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
            let comments = Regex::new(if html {
                r"(?s)<!--(.*?)-->"
            } else {
                r"(?s)/\*(.*?)\*/"
            })?;
            for c in comments.captures_iter(s) {
                self.directive(f, &c[1])
            }
            let clean = comments.replace_all(s, " ");
            let pattern = if html {
                r#"(?i)<(?:link|script|img|source)\b[^>]*?\s(?:href|src)\s*=\s*["']([^"']+)["']"#
            } else {
                r#"(?i)(?:url\(\s*["']?|@import\s+["'])([^"'\s)]+)"#
            };
            for c in Regex::new(pattern)?.captures_iter(&clean) {
                self.link(f, f, &c[1], if html { "HTML" } else { "CSS" })
            }
        }
        Ok(())
    }
    fn module(&mut self, f: &str, s: &str) -> Result<()> {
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
            self.directive(f, comment.content_span().source_text(s))
        }
        let record = parsed.module_record.ok_or("missing module record")?;
        let mut targets = BTreeMap::new();
        for spec in record.requested_modules.keys().map(|s| s.as_str()) {
            let target = if spec.starts_with('#') {
                self.subpaths.insert((f.into(), spec.to_owned()));
                self.manifest["imports"]
                    .get(spec)
                    .and_then(Value::as_str)
                    .filter(|p| local_path(p))
                    .and_then(|p| self.resolver.resolve("package.json", p))
            } else if spec.starts_with(['.', '/']) {
                let path = spec.split(['?', '#']).next().unwrap();
                if let Some(relative) = path.strip_prefix('/') {
                    self.public
                        .as_ref()
                        .map(|dir| format!("{dir}/{relative}"))
                        .filter(|p| self.files.contains(p))
                        .or_else(|| self.files.contains(relative).then(|| relative.to_owned()))
                } else {
                    self.resolver.resolve(f, path)
                }
            } else {
                if !spec.contains(':') && !nodejs_built_in_modules::is_nodejs_builtin_module(spec) {
                    let name = spec
                        .split('/')
                        .take(if spec.starts_with('@') { 2 } else { 1 })
                        .collect::<Vec<_>>()
                        .join("/");
                    self.evidence.insert((
                        f.into(),
                        format!("@types/{}", name.trim_start_matches('@').replace('/', "__")),
                        "imported package",
                    ));
                    self.imports.insert((f.into(), name));
                }
                let Some(dest) = self.packages.get(spec) else {
                    continue;
                };
                Some(dest.clone())
            };
            if let Some(target) = target {
                self.edges
                    .insert((f.into(), target.clone(), format!("module {spec}")));
                targets.insert(spec.to_string(), target);
            } else {
                self.missing.insert((f.into(), spec.to_string()));
            }
        }
        let semantic = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program)
            .semantic;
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
        for node in semantic.nodes().iter() {
            let span = node.kind().span();
            let line = || {
                1 + s.as_bytes()[..span.start as usize]
                    .iter()
                    .filter(|&&b| b == b'\n')
                    .count()
            };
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
                        if l.value.as_str().unwrap_or_default().starts_with(['.', '/']) {
                            self.link(f, f, l.value.as_str().unwrap_or_default(), "import()")
                        }
                    } else {
                        if let Expression::Identifier(id) = &i.source
                            && let Some(path) = constant(id)
                            && path.starts_with(['.', '/'])
                        {
                            if !self.connect(f, f, path, "const import()") {
                                self.warnings.push((
                                    f.into(),
                                    line(),
                                    "untracked module target".into(),
                                ));
                            }
                        } else {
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
                            if l.value.starts_with('.') {
                                self.link(f, f, l.value.as_str().unwrap_or_default(), "require")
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
                    ) && let Some(Argument::StringLiteral(l)) = arg
                        && let Some(name) = l.value.as_str()
                        && !name.contains(['/', '\\'])
                        && !matches!(
                            name,
                            "node" | "git" | "sha256sum" | "npm" | "pnpm" | "npx" | "sh" | "bash"
                        )
                        && !["dependencies", "devDependencies", "optionalDependencies"]
                            .iter()
                            .any(|group| self.manifest[group].get(name).is_some())
                    {
                        facts.binaries.insert(name.to_string());
                    }
                    if !matches!(
                        import.source.value.as_str().unwrap_or_default(),
                        "fs" | "node:fs" | "node:fs/promises" | "fs/promises"
                    ) {
                        continue;
                    }
                    let op = binding.imported.span().source_text(s);
                    if matches!(op, "readFileSync" | "readFile" | "copyFileSync") {
                        if let Some(Argument::StringLiteral(l)) = arg {
                            self.link(f, "package.json", l.value.as_str().unwrap_or_default(), op)
                        } else if let Some(Argument::Identifier(id)) = arg
                            && let Some(path) = constant(id)
                            && self.connect(f, "package.json", path, op)
                        {
                            // The binding points to a tracked file.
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
                                warn(self, op)
                            }
                        }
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
                AstKind::AssignmentExpression(a) => {
                    if let Some((_, attr @ ("src" | "href"))) =
                        a.left.span().source_text(s).rsplit_once('.')
                    {
                        if let Expression::StringLiteral(l) = &a.right {
                            self.link(f, "index.html", l.value.as_str().unwrap_or_default(), "DOM")
                        } else {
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
                            warn(self, &format!("JSX {attr}"))
                        } else {
                            self.link(f, "index.html", text.trim_matches(['"', '\'']), "JSX")
                        }
                    }
                }
                _ => {}
            }
        }
        self.modules.insert(f.to_string(), facts);
        Ok(())
    }
}

pub fn run(files: HashSet<String>, args: &[String]) -> Result<bool> {
    if args.iter().any(|a| {
        !matches!(
            a.as_str(),
            "--strict-dynamic" | "--no-cloudflare" | "--no-actions"
        )
    }) {
        return Err("unknown project option".into());
    }
    let mut g = Graph {
        evidence: BTreeSet::new(),
        cloudflare: !args.iter().any(|s| s == "--no-cloudflare"),
        modules: BTreeMap::new(),
        packages: BTreeMap::new(),
        subpaths: BTreeSet::new(),
        catalogs: Value::Null,
        resolver: Resolver::new(&files),
        files,
        public: Some("public".into()),
        worker: None,
        roots: BTreeMap::new(),
        edges: BTreeSet::new(),
        imports: BTreeSet::new(),
        missing: BTreeSet::new(),
        manifest: Value::Null,
        warnings: Vec::new(),
        ignored: BTreeSet::new(),
        diagnostics: vec![],
    };
    g.entries(!args.iter().any(|s| s == "--no-cloudflare"))?;
    g.workspace()?;
    g.commands(!args.iter().any(|s| s == "--no-actions"))?;
    if !args.iter().any(|s| s == "--no-cloudflare")
        && g.worker.is_some()
        && let Some(dir) = g.public.clone()
    {
        for file in ["_headers", "_redirects"] {
            g.root(&format!("{dir}/{file}"), "Cloudflare static asset metadata");
        }
    }
    g.ignores()?;
    let mut candidates = BTreeSet::new();
    for f in g.files.iter().cloned().collect::<BTreeSet<_>>() {
        let asset = f.ends_with(".css") || f.ends_with(".html") || f.ends_with(".webmanifest");
        if script(&f) {
            g.module(&f, &read(&f)?)?
        }
        if asset {
            g.asset(&f, &read(&f)?)?
        }
        candidates.insert(f);
    }
    for f in &g.ignored {
        g.roots.insert(f.clone(), "explicit ignore".into());
    }
    if g.roots.is_empty() {
        return Err("no supported project entry".into());
    }
    let mut outgoing = BTreeMap::<_, Vec<_>>::new();
    for (from, to, _) in &g.edges {
        outgoing.entry(from).or_default().push(to);
    }
    let mut todo: Vec<_> = g.roots.keys().collect();
    let mut used = BTreeSet::new();
    while let Some(f) = todo.pop() {
        if used.insert(f)
            && let Some(next) = outgoing.get(f)
        {
            todo.extend(next)
        }
    }
    candidates.retain(|f| !used.contains(f));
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
    println!(
        "{}",
        json!({"modules":super::modules::report(&g.modules,&used,&g.roots,&g.edges),"catalogs":g.catalogs,"staticImports":g.static_imports(&used),"roots":g.roots,"edges":edges,"unused":candidates,"unresolved":warnings,"suppressed":suppressed,"diagnostics":g.diagnostics})
    );
    Ok(!candidates.is_empty()
        || !g.diagnostics.is_empty()
        || (!warnings.is_empty() && args.iter().any(|a| a == "--strict-dynamic")))
}
