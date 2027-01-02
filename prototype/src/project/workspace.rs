use super::*;
use std::collections::HashMap;

#[derive(Default)]
struct Usage<'a> {
    referenced: BTreeSet<&'a String>,
    subpaths: BTreeSet<&'a String>,
    missing: Vec<&'a (String, String)>,
    evidence: Vec<&'a (String, String, &'static str)>,
}

impl Graph {
    pub(super) fn owner(&self, file: &str) -> &str {
        let mut path = file;
        while let Some((dir, _)) = path.rsplit_once('/') {
            if let Some((key, _)) = self.manifests.get_key_value(&format!("{dir}/package.json")) {
                return key;
            }
            path = dir;
        }
        "package.json"
    }
    pub(super) fn import_reports(
        &self,
        used: &BTreeSet<&String>,
    ) -> (Value, BTreeMap<&str, Value>) {
        let mut usage = BTreeMap::<&str, Usage>::new();
        for (file, name) in &self.imports {
            if used.contains(file) {
                usage
                    .entry(self.owner(file))
                    .or_default()
                    .referenced
                    .insert(name);
            }
        }
        for (file, name) in &self.subpaths {
            if used.contains(file) {
                usage
                    .entry(self.owner(file))
                    .or_default()
                    .subpaths
                    .insert(name);
            }
        }
        for item in self.missing.difference(&self.git_ignored) {
            if used.contains(&item.0) {
                usage
                    .entry(self.owner(&item.0))
                    .or_default()
                    .missing
                    .push(item);
            }
        }
        for item in &self.evidence {
            if used.contains(&item.0) {
                usage
                    .entry(self.owner(&item.0))
                    .or_default()
                    .evidence
                    .push(item);
            }
        }
        let mut reports: BTreeMap<_, _> = self
            .manifests
            .iter()
            .map(|(k, manifest)| {
                (
                    k.as_str(),
                    Self::static_imports(manifest, usage.remove(k.as_str()).unwrap_or_default()),
                )
            })
            .collect();
        (reports.remove("package.json").unwrap(), reports)
    }
    // Resolve from the consumer's own package for #imports, and from a
    // selected workspace's virtual package scope for package self-references.
    fn target(&self, manifest: &str, spec: &str, mode: &str) -> Option<String> {
        let pkg = &self.manifests[manifest];
        if spec.starts_with('#') || pkg.get("exports").is_some() {
            return self.resolver.request(manifest, spec, mode);
        }
        let sub = spec.strip_prefix(pkg["name"].as_str()?)?;
        if !sub.is_empty() {
            return self.resolver.resolve(manifest, &format!(".{sub}"));
        }
        for field in ["main", "module", "types"] {
            if let Some(path) = pkg[field].as_str()
                && let Some(dest) = self.resolver.resolve(manifest, &format!("./{path}"))
            {
                return Some(dest);
            }
        }
        self.resolver.resolve(manifest, "./index")
    }
    pub(super) fn request(
        &mut self,
        file: &str,
        spec: &str,
        mode: &str,
        kind: &str,
    ) -> Option<String> {
        if !spec.starts_with(['.', '/'])
            && let Some(target) = self.alias_target(file, spec)
        {
            self.edges
                .insert((file.into(), target.clone(), format!("{kind} alias {spec}")));
            return Some(target);
        }
        let dest = if spec.starts_with('#') {
            // 解決先のファイルとは別に、選択された imports キーだけを使用済みにする。
            if let Some(map) = self.manifests[self.owner(file)]["imports"].as_object() {
                let key = map.get_key_value(spec).map(|(k, _)| k).or_else(|| {
                    map.keys()
                        .filter_map(|k| {
                            let (head, tail) = k.split_once('*')?;
                            if tail.contains('*')
                                || spec.strip_prefix(head)?.strip_suffix(tail)?.is_empty()
                            {
                                return None;
                            }
                            Some((head.len(), tail.len(), k))
                        })
                        .max()
                        .map(|(_, _, k)| k)
                });
                if let Some(key) = key {
                    self.subpaths.insert((file.into(), key.clone()));
                }
            }
            self.target(self.owner(file), spec, mode)
        } else if spec.starts_with(['.', '/']) {
            let path = spec.split(['?', '#']).next().unwrap();
            if let Some(relative) = path.strip_prefix('/') {
                self.public
                    .as_ref()
                    .map(|dir| format!("{dir}/{relative}"))
                    .filter(|p| self.files.contains(p))
                    .or_else(|| self.files.contains(relative).then(|| relative.to_owned()))
            } else {
                self.resolver.resolve(file, path)
            }
        } else {
            if spec.contains(':') || nodejs_built_in_modules::is_nodejs_builtin_module(spec) {
                return None;
            }
            let name = spec
                .split('/')
                .take(if spec.starts_with('@') { 2 } else { 1 })
                .collect::<Vec<_>>()
                .join("/");
            if self
                .packages
                .get(&name)
                .is_none_or(|p| p != self.owner(file))
            {
                self.evidence.insert((
                    file.into(),
                    format!("@types/{}", name.trim_start_matches('@').replace('/', "__")),
                    "imported package",
                ));
                self.imports.insert((file.into(), name.clone()));
            }
            let manifest = self.packages.get(&name)?;
            self.target(manifest, spec, mode)
        };
        if let Some(target) = &dest {
            let why = if kind == "module" {
                format!("module {spec} ({mode})")
            } else {
                kind.into()
            };
            self.edges.insert((file.into(), target.clone(), why));
        } else {
            self.missing.insert((file.into(), spec.into()));
        }
        dest
    }
    fn package_entries(&mut self, manifest: &str, pkg: &Value) -> Result<()> {
        let dir = manifest.trim_end_matches("package.json");
        if !dir.is_empty() {
            for entry in [
                "README.md",
                "tsconfig.json",
                "index.html",
                "vite.config.js",
                "vite.config.ts",
                "vite.config.mjs",
            ] {
                self.root(&format!("{dir}{entry}"), "workspace project entry")
            }
        }
        if pkg.get("exports").is_some() {
            if let Some(name) = pkg["name"].as_str() {
                for mode in ["import", "require", "types"] {
                    if let Some(entry) = self.target(manifest, name, mode) {
                        self.edges.insert((
                            manifest.into(),
                            entry,
                            format!("package entry ({mode})"),
                        ));
                    }
                }
            }
        } else if let Some(name) = pkg["name"].as_str()
            && let Some(entry) = self.target(manifest, name, "import")
        {
            self.edges
                .insert((manifest.into(), entry, "package entry".into()));
        }
        let main = if pkg.get("exports").is_none() {
            &pkg["main"]
        } else {
            &Value::Null
        };
        for v in [main, &pkg["bin"]]
            .into_iter()
            .chain(pkg["bin"].as_object().into_iter().flat_map(|o| o.values()))
        {
            if let Some(f) = v.as_str() {
                self.root(
                    &format!("{dir}{}", f.trim_start_matches("./")),
                    "package.json main/bin",
                )
            }
        }
        for (name, cmd) in pkg["scripts"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(key, v)| Some((key, v.as_str()?)))
        {
            let (cwd, tail) = shell_prefix(dir, cmd);
            let mut known = cwd.is_some();
            let cwd = cwd.unwrap_or_default();
            let base = if cwd.is_empty() {
                "package.json".to_string()
            } else {
                format!("{cwd}/package.json")
            };
            let mut line = 1;
            if cmd.contains('$') || cmd.contains("cd ") {
                let literal = serde_json::to_string(cmd)?;
                line = read(manifest)?
                    .lines()
                    .position(|line| line.contains(&literal))
                    .unwrap_or(0)
                    + 1;
                if known {
                    self.shell_paths(manifest, &base, tail, line, &format!("scripts.{name}"));
                }
            }
            for args in script_commands(tail) {
                let argv = command_args(&args);
                self.command_tools(manifest, argv);
                let mut words = argv.iter().map(String::as_str);
                let tool = words.next();
                if matches!(tool, Some("cd" | "pushd" | "popd")) {
                    known = false;
                }
                if !known {
                    if matches!(
                        tool,
                        Some(
                            "node" | "tsx" | "python" | "python3" | "bash" | "sh" | "tsc" | "quint"
                        )
                    ) {
                        self.warnings.push((
                            manifest.into(),
                            line,
                            format!("unknown shell directory in scripts.{name}"),
                        ));
                    }
                    continue;
                }
                match tool {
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
                                self.connect(manifest, &base, &config, "TypeScript project");
                            }
                        }
                    }
                    Some("quint") if words.next() == Some("run") => {
                        if let Some(model) = words.next() {
                            self.connect(manifest, &base, model, "Quint model");
                        }
                    }
                    Some("bash" | "sh" | "python" | "python3") => {
                        if let Some(path) = words.next()
                            && !path.starts_with(['-', '/'])
                            && !path.contains('$')
                        {
                            self.connect(manifest, &base, path, &format!("scripts.{name}"));
                        }
                    }
                    Some("node" | "tsx") => self.node_command(
                        manifest,
                        &base,
                        &argv[1..],
                        line,
                        &format!("scripts.{name}"),
                    ),
                    Some("vitest") => {
                        let paths: Vec<_> = words
                            .take_while(|s| !s.starts_with('-'))
                            .filter(|w| *w != "run")
                            .collect();
                        self.tests(manifest, &paths, "package.json vitest");
                    }
                    Some("playwright") if words.next() == Some("test") => {
                        for f in ["playwright.config.ts", "playwright.config.js"] {
                            let path = format!("{dir}{f}");
                            let f = path.as_str();
                            if self.files.contains(f) {
                                self.root(f, "package.json playwright");
                                let config = read(f)?;
                                if let Some(dir) =
                                    capture(&config, r#"\btestDir\s*:\s*["']([^"']+)["']"#)
                                {
                                    self.tests(manifest, &[dir], "Playwright testDir")
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
    pub(super) fn node_command(
        &mut self,
        source: &str,
        base: &str,
        args: &[String],
        line: usize,
        label: &str,
    ) {
        let mut words = args.iter().map(String::as_str);
        while let Some(arg) = words.next() {
            let (flag, inline) = arg
                .split_once('=')
                .map_or((arg, None), |(k, v)| (k, Some(v)));
            match flag {
                "-e" | "--eval" | "-p" | "--print" => return,
                "-r"
                | "--require"
                | "--import"
                | "--loader"
                | "--experimental-loader"
                | "--env-file"
                | "--env-file-if-exists"
                | "--conditions"
                | "-C"
                | "--input-type" => {
                    let Some(value) = inline.or_else(|| words.next()) else {
                        return;
                    };
                    if matches!(flag, "--conditions" | "-C" | "--input-type") {
                        continue;
                    }
                    if value.contains('$') {
                        self.warnings.push((
                            source.into(),
                            line,
                            format!("dynamic {flag} in {label}"),
                        ));
                    } else if flag.starts_with("--env-file")
                        || value.starts_with("./")
                        || value.starts_with("../")
                    {
                        self.connect(source, base, value, &format!("{label} {flag}"));
                    } else if !value.contains(':') && !value.starts_with('/') {
                        self.request(
                            source,
                            value,
                            if matches!(flag, "-r" | "--require") {
                                "require"
                            } else {
                                "import"
                            },
                            label,
                        );
                    }
                }
                _ if arg.starts_with('-') => continue,
                _ => {
                    if arg.contains('$') {
                        if args.first().is_some_and(|s| s.starts_with('-')) {
                            self.warnings.push((
                                source.into(),
                                line,
                                format!("dynamic script target in {label}"),
                            ));
                        }
                    } else if script(arg) && !arg.starts_with('/') {
                        if source == base {
                            let dir = base.trim_end_matches("package.json");
                            self.root(
                                &format!("{dir}{}", arg.trim_start_matches("./")),
                                "package.json script",
                            );
                        } else {
                            self.connect(source, base, arg, label);
                        }
                    }
                    return;
                }
            }
        }
    }

    // npm はルートの shrinkwrap を優先する。推移依存や古い lock の bin は根拠にしない。
    fn npm_lock(&mut self, root: &Value) -> Result<()> {
        let Some(lock) = ["npm-shrinkwrap.json", "package-lock.json"]
            .into_iter()
            .find(|path| self.files.contains(*path))
        else {
            return Ok(());
        };
        self.root(lock, "npm lockfile");
        let Ok(data) = serde_json::from_str::<Value>(&read(lock)?) else {
            return Ok(());
        };
        if !matches!(data["lockfileVersion"].as_u64(), Some(2 | 3)) {
            return Ok(());
        }
        let packages = &data["packages"];
        for group in ["dependencies", "devDependencies", "optionalDependencies"] {
            for (name, spec) in root[group].as_object().into_iter().flatten() {
                let entry = &packages[format!("node_modules/{name}")];
                if spec.as_str().is_none_or(str::is_empty)
                    || packages[""][group][name] != *spec
                    || entry["version"] != *spec
                    || entry["link"] == true
                {
                    continue;
                }
                let bins = self.npm_bins.entry(name.clone()).or_default();
                if let Some(map) = entry["bin"].as_object() {
                    for (bin, path) in map {
                        if path.as_str().is_some_and(|p| !p.is_empty()) {
                            bins.insert(bin.clone());
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) fn command_tools(&mut self, file: &str, argv: &[String]) {
        let Some((first, args)) = argv.split_first() else {
            return;
        };
        let tool = first
            .strip_prefix("./node_modules/.bin/")
            .or_else(|| first.strip_prefix("node_modules/.bin/"))
            .unwrap_or(first);
        let owner = self.owner(file);
        let root = owner == "package.json";
        let mut locked = self
            .npm_bins
            .iter()
            .filter(|(_, bins)| root && bins.contains(tool));
        let package = if let Some((name, _)) = locked.next() {
            if locked.next().is_some() {
                return;
            }
            name.as_str()
        } else {
            let known = match tool {
                // pnpm の hasBin はコマンド名を含まない。既知の公開名だけを対応付ける。
                "unused-check" => {
                    let pkg = &self.manifests[owner];
                    let groups = ["dependencies", "devDependencies", "optionalDependencies"];
                    if groups.iter().any(|g| pkg[*g].get(tool).is_some())
                        || !groups.iter().any(|g| {
                            pkg[*g]["@ttokutake/unused-check"]
                                .as_str()
                                .is_some_and(|v| !v.contains([':', '/', '@']))
                        })
                    {
                        return;
                    }
                    "@ttokutake/unused-check"
                }
                "tsc" | "tsserver" => "typescript",
                "quint" => "@informalsystems/quint",
                "biome" => "@biomejs/biome",
                "playwright" => "@playwright/test",
                "knip" | "vite" | "vitest" | "tsx" | "wrangler" => tool,
                _ => return,
            };
            if root && self.npm_bins.contains_key(known) {
                return;
            }
            known
        };
        self.evidence
            .insert((file.into(), package.into(), "script command"));
        if package == "vitest"
            && args
                .iter()
                .any(|w| w == "--coverage" || w == "--coverage.enabled=true")
        {
            self.evidence
                .insert((file.into(), "@vitest/coverage-v8".into(), "Vitest coverage"));
        }
    }
    // 外部転送・配列・無効な分岐を含むマップは未使用キーの候補にしない。
    fn local_import_target(value: &Value, pattern: bool, depth: usize) -> bool {
        match value {
            Value::String(path) => {
                path.starts_with("./")
                    && (pattern || !path.contains('*'))
                    && !path.split('/').any(|p| p == "..")
            }
            Value::Object(map) if depth < 16 && !map.is_empty() => {
                map.iter().all(|(key, target)| {
                    !key.starts_with('.')
                        && !key.bytes().all(|b| b.is_ascii_digit())
                        && Self::local_import_target(target, pattern, depth + 1)
                })
            }
            _ => false,
        }
    }
    fn static_imports(manifest: &Value, usage: Usage) -> Value {
        let Usage {
            referenced,
            subpaths: requested,
            missing,
            mut evidence,
        } = usage;
        let mut declared = BTreeSet::new();
        let mut groups = BTreeMap::new();
        for group in [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ] {
            let names: BTreeSet<_> = manifest[group]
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
                manifest["peerDependencies"].get(name.as_str()).is_some()
                    && manifest["peerDependenciesMeta"][name.as_str()]["optional"] == true
            })
            .collect();
        let subpaths: Vec<_> = manifest["imports"]
            .as_object()
            .into_iter()
            .flat_map(|o| o.iter())
            .filter(|(key, val)| {
                key.starts_with('#')
                    && key.len() > 1
                    && !key.starts_with("#/")
                    && key.matches('*').count() <= 1
                    && Self::local_import_target(val, key.contains('*'), 0)
                    && !requested.contains(*key)
            })
            .map(|(key, _)| key)
            .collect();
        let unlisted: Vec<_> = referenced.difference(&declared).collect();
        evidence.retain(|(_, name, _)| declared.contains(name));
        let mut candidates = groups.clone();
        candidates.retain(|group, _| matches!(*group, "dependencies" | "devDependencies"));
        for names in candidates.values_mut() {
            names.retain(|name| !evidence.iter().any(|(_, pkg, _)| pkg == *name));
        }
        json!({"evidence":evidence,"unusedDependencyCandidates":candidates,"subpaths":subpaths,"withoutStaticImport":groups,"unlisted":unlisted,"optionalPeerDependencies":optional,"unresolved":missing})
    }
    pub(super) fn workspace(&mut self, conditions: &[&str]) -> Result<()> {
        let mut raw = HashMap::new();
        let root = if self.files.contains("package.json") {
            let text = read("package.json")?;
            let value = serde_json::from_str(&text)?;
            raw.insert("package.json".into(), text);
            value
        } else {
            Value::Null
        };
        if root.is_object() {
            self.npm_lock(&root)?;
        }
        let config = "pnpm-workspace.yaml";
        let yaml = if self.files.contains(config) {
            read(config)?
        } else {
            String::new()
        };
        let mut patterns: Vec<_> = root["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect();
        let mut catalogs = BTreeSet::new();
        let mut section = "";
        let mut namespace = "";
        // Simple package lists and scalar catalog entries. Do not infer missing names from unsupported YAML.
        let mut complete = true;
        for line in yaml.lines() {
            let text = line.trim();
            if text.is_empty() || text.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if indent == 0 {
                if let Some(list) = text
                    .strip_prefix("packages:")
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                {
                    let inner = list
                        .strip_prefix('[')
                        .and_then(|s| s.strip_suffix(']'))
                        .ok_or("unsupported workspace list")?;
                    for pattern in inner.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        patterns.push(pattern.trim_matches(['\'', '"']).to_string());
                    }
                }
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
        self.manifests.insert("package.json".into(), root);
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
                    if p.starts_with('!') {
                        selected = false;
                        break;
                    }
                    selected = true
                }
            }
            if !selected {
                continue;
            }
            self.roots.insert(file.clone(), "workspace manifest".into());
            let text = read(file)?;
            self.manifests
                .insert(file.clone(), serde_json::from_str(&text)?);
            raw.insert(file.clone(), text);
        }
        self.resolver = Resolver::with_manifests(&self.files, raw, conditions);
        for (file, pkg) in &self.manifests {
            if let Some(name) = pkg["name"].as_str()
                && self.packages.insert(name.into(), file.clone()).is_some()
            {
                return Err(format!("ambiguous workspace package {name}").into());
            }
        }
        for (file, pkg) in self.manifests.clone() {
            self.package_entries(&file, &pkg)?;
        }
        let mut refs = BTreeSet::new();
        for manifest in self.manifests.values() {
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
}

// Accept simple path aliases only after resolving the imported path binding.
// Configuration is parsed by the same Oxc pass as the rest of the project.
impl Graph {
    pub(super) fn vite_aliases(&mut self, file: &str, sem: &oxc_semantic::Semantic) {
        use crate::modules::{field, imported};
        use oxc_ast::ast::{ExportDefaultDeclarationKind, ObjectPropertyKind};
        let owner = self.owner(file).to_owned();
        if format!(
            "{}{}",
            owner.trim_end_matches("package.json"),
            file.rsplit('/').next().unwrap()
        ) != file
        {
            return;
        }
        let mut rules = vec![];
        for node in sem.nodes().iter() {
            let AstKind::ExportDefaultDeclaration(d) = node.kind() else {
                continue;
            };
            let Some(export) = d.declaration.as_expression() else {
                continue;
            };
            let object = if let ExportDefaultDeclarationKind::CallExpression(call) = &d.declaration
            {
                if !imported(sem, &call.callee, "vite", "defineConfig") {
                    continue;
                }
                let Some(config) = call.arguments.first().and_then(Argument::as_expression) else {
                    continue;
                };
                config
            } else {
                export
            };
            let Some(Expression::ObjectExpression(aliases)) =
                field(object, "resolve").and_then(|o| field(o, "alias"))
            else {
                continue;
            };
            for item in &aliases.properties {
                let ObjectPropertyKind::ObjectProperty(p) = item else {
                    continue;
                };
                let Some(key) = p.key.static_name() else {
                    continue;
                };
                let Expression::CallExpression(call) = &p.value else {
                    continue;
                };
                let [Argument::StringLiteral(path)] = call.arguments.as_slice() else {
                    continue;
                };
                let Some(dir) = path.value.as_str() else {
                    continue;
                };
                if dir.starts_with('/') || dir.contains([':', '*']) {
                    continue;
                }
                let valid = match &call.callee {
                    Expression::StaticMemberExpression(m) if m.property.name == "resolve" => {
                        let Expression::Identifier(id) = &m.object else {
                            continue;
                        };
                        let Some(sym) = id
                            .reference_id
                            .get()
                            .and_then(|r| sem.scoping().get_reference(r).symbol_id())
                        else {
                            continue;
                        };
                        let decl = sem.symbol_declaration(sym);
                        matches!(
                            decl.kind(),
                            AstKind::ImportDefaultSpecifier(_)
                                | AstKind::ImportNamespaceSpecifier(_)
                        ) && matches!(sem.nodes().parent_kind(decl.id()),AstKind::ImportDeclaration(i) if matches!(i.source.value.as_str(),Some("node:path"|"path")))
                    }
                    expr => {
                        imported(sem, expr, "node:path", "resolve")
                            || imported(sem, expr, "path", "resolve")
                    }
                };
                if valid {
                    let Some(key) = key.as_str().map(str::to_string) else {
                        continue;
                    };
                    rules.push((key.clone(), dir.into()));
                    rules.push((format!("{key}/*"), format!("{dir}/*")));
                }
            }
        }
        self.aliases.entry(owner).or_default().splice(..0, rules);
    }
    pub(super) fn ts_paths(&mut self, file: &str, options: &Value) {
        let base = options["baseUrl"].as_str().unwrap_or(".");
        let owner = self.owner(file).to_owned();
        let rules = self.aliases.entry(owner).or_default();
        for (key, targets) in options["paths"].as_object().into_iter().flatten() {
            if key.matches('*').count() > 1 {
                continue;
            }
            for target in targets
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !target.starts_with('/') && !base.starts_with('/') && !target.contains(':') {
                    rules.push((key.clone(), format!("{base}/{target}")));
                }
            }
        }
        rules.sort_by_key(|(key, _)| std::cmp::Reverse(key.find('*').unwrap_or(usize::MAX)));
    }
    fn alias_target(&self, file: &str, spec: &str) -> Option<String> {
        let owner = self.owner(file);
        for (key, path) in self.aliases.get(owner)? {
            let target = if let Some((before, after)) = key.split_once('*') {
                let Some(part) = spec
                    .strip_prefix(before)
                    .and_then(|v| v.strip_suffix(after))
                else {
                    continue;
                };
                path.replace('*', part)
            } else if spec == key {
                path.clone()
            } else {
                continue;
            };
            if let Some(dest) = self.resolver.resolve(owner, &format!("./{target}")) {
                return Some(dest);
            }
        }
        None
    }
}

pub(super) fn command_args(args: &[String]) -> &[String] {
    let mut argv = args;
    while argv.first().is_some_and(|s| {
        s.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    }) {
        argv = &argv[1..];
    }
    if let [runner, exec, rest @ ..] = argv
        && matches!(runner.as_str(), "pnpm" | "npm")
        && exec == "exec"
    {
        argv = if rest.first().is_some_and(|s| s == "--") {
            &rest[1..]
        } else {
            rest
        };
    }

    argv
}

// npm script の単純な cat ヒアドキュメントだけを読み飛ばす。
// 閉じ行のない入力やコマンド置換を含む未引用の本文は対象外。
fn cat_data(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> bool {
    static START: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r#"^<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))[ \t]*\r?$"#)
            .unwrap()
    });
    let mut scan = chars.clone();
    let header: String = scan.by_ref().take_while(|&c| c != '\n').collect();
    let Some(m) = START.captures(&header) else {
        return false;
    };
    let marker = m.iter().skip(2).flatten().next().unwrap().as_str();
    while scan.peek().is_some() {
        let row: String = scan.by_ref().take_while(|&c| c != '\n').collect();
        let row = row.trim_end_matches('\r');
        let row = if &m[1] == "-" {
            row.trim_start_matches('\t')
        } else {
            row
        };
        if row == marker {
            *chars = scan;
            return true;
        }
        if m.get(4).is_some() && row.contains(['$', '`', '\\']) {
            return false;
        }
    }
    false
}

// コマンド位置の引用されていない予約語だけを読み飛ばし、条件の真偽は推測しない。
pub(super) fn script_commands(text: &str) -> Vec<Vec<String>> {
    let mut commands = vec![];
    let mut args = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut chars = text.chars().peekable();
    let mut quoted = false;
    while let Some(ch) = chars.next() {
        if matches!(ch, '\\' | '\'' | '"') {
            quoted = true;
        }
        match ch {
            '\\' if quote != Some('\'') => {
                let Some(next) = chars.next() else {
                    return commands;
                };
                word.push(next);
            }
            '$' if quote != Some('\'') && chars.peek() == Some(&'(') => {
                // A simple command substitution runs even in double quotes. Do not
                // infer its result, recurse into nesting or parse the remaining tail.
                chars.next();
                let mut inner = String::new();
                for next in chars.by_ref() {
                    if next == ')' {
                        commands.extend(script_commands(&inner));
                        break;
                    }
                    if matches!(next, '(' | '$' | '\u{60}' | '\\') {
                        break;
                    }
                    inner.push(next);
                }
                return commands;
            }
            '`' if quote != Some('\'') => return commands,
            _ if quote == Some(ch) => quote = None,
            _ if quote.is_some() => word.push(ch),
            '\'' | '"' => quote = Some(ch),
            '#' if word.is_empty() => while chars.next_if(|&c| c != '\n').is_some() {},
            '<' if word.is_empty()
                && args == ["cat"]
                && chars.peek() == Some(&'<')
                && cat_data(&mut chars) =>
            {
                commands.push(std::mem::take(&mut args));
                quoted = false;
            }
            '|' | '&' | ';' | '\n' | ' ' | '\t' => {
                if args.is_empty()
                    && !quoted
                    && matches!(
                        word.as_str(),
                        "if" | "elif" | "then" | "else" | "while" | "until" | "do" | "!"
                    )
                {
                    word.clear();
                } else if !word.is_empty() {
                    args.push(std::mem::take(&mut word));
                }
                quoted = false;
                if !matches!(ch, ' ' | '\t') && !args.is_empty() {
                    commands.push(std::mem::take(&mut args));
                }
            }
            _ => word.push(ch),
        }
    }
    if quote.is_none() {
        if !word.is_empty() {
            args.push(word);
        }
        if !args.is_empty() {
            commands.push(args);
        }
    }
    commands
}

// Git 自身にディレクトリ規則・否定・追跡済みの優先順位を判定させる。
// 実在しないパスも対象。参照先は開かず、判定に失敗したら未解決のまま残す。
pub(super) fn ignored_imports(g: &Graph, used: &BTreeSet<&String>) -> BTreeSet<(String, String)> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let mut paths = BTreeMap::<String, Vec<_>>::new();
    for (file, spec) in &g.missing {
        if !used.contains(file) || !(spec.starts_with("./") || spec.starts_with("../")) {
            continue;
        }
        let dir = file.rsplit_once('/').map_or("", |(dir, _)| dir);
        let Some(path) = relative_output(dir, spec.split(['?', '#']).next().unwrap()) else {
            continue;
        };
        if !path.is_empty() && !path.contains('\0') && !g.files.contains(&path) {
            paths.entry(path).or_default().push((file, spec));
        }
    }
    if paths.is_empty() {
        return BTreeSet::new();
    }
    let input: Vec<u8> = paths.keys().flat_map(|p| p.bytes().chain([0])).collect();
    let Ok(mut git) = Command::new("git")
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return BTreeSet::new();
    };
    let mut stdin = git.stdin.take().unwrap();
    // 大量の一致で入出力が互いに待ち続けないようにする。
    let result = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(&input));
        let output = git.wait_with_output();
        (writer.join(), output)
    });
    let (Ok(Ok(())), Ok(out)) = result else {
        return BTreeSet::new();
    };
    if !out.status.success() {
        return BTreeSet::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter_map(|path| paths.get(path))
        .flatten()
        .map(|(file, spec)| ((*file).clone(), (*spec).clone()))
        .collect()
}
