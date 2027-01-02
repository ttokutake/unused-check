// 調査専用。既存の到達集合、診断、除外、修正の根拠には書き戻さない。
use super::*;
type Roles = BTreeSet<&'static str>;
type Key = (String, String);

#[derive(Default)]
pub(super) struct Evidence {
    pub named: BTreeMap<Key, BTreeSet<(String, usize)>>,
    pub entries: BTreeSet<Key>,
    pub direct: BTreeSet<Key>,
    pub workers: BTreeSet<Key>,
}

fn classification(roles: &Roles) -> &'static str {
    if roles.contains("production") && roles.contains("test") {
        "shared"
    } else if roles.contains("production") {
        "production"
    } else if roles.len() == 1 && roles.contains("test") {
        "testOnly"
    } else if roles.len() == 1 && roles.contains("development") {
        "development"
    } else {
        "unknown"
    }
}

impl Evidence {
    pub fn report(&self, g: &Graph, used: &BTreeSet<&String>) -> Value {
        let mut entries = vec![];
        let mut todo = vec![];
        // 同じファイルを CLI とテストの両方が入口にすることがある。
        let roots: BTreeSet<_> = g
            .roots
            .iter()
            .chain(self.entries.iter().map(|(f, r)| (f, r)))
            .collect();
        for (file, reason) in roots {
            let role = match reason.as_str() {
                "HTML entry" | "wrangler.json" | "wrangler.jsonc" => "production",
                "package.json vitest" | "Playwright testDir" | "package.json playwright" => "test",
                "Vite config" => "development",
                _ if script(file) => "unknown",
                _ => continue,
            };
            entries.push(json!({"file":file,"role":role,"reason":reason}));
            todo.push((file, role));
        }
        // Wrangler の生成先と build の直列コマンドが一致した場合だけ、先頭の固定 import を追う。
        if let [(writer, dest)] = self.workers.iter().collect::<Vec<_>>().as_slice()
            && used.contains(writer)
            && used.contains(dest)
            && g.manifests["package.json"]["scripts"]["build"]
                .as_str()
                .is_some_and(|s| {
                    s == format!("node {writer}") || s == format!("vite build && node {writer}")
                })
            && g.writes
                .keys()
                .filter(|(path, ..)| Some(path) == g.worker.as_ref())
                .count()
                == 1
        {
            entries.push(json!({"file":dest,"role":"production","reason":"generated Worker import","writer":writer,"output":g.worker}));
            todo.push((dest, "production"));
        }
        let mut outgoing = BTreeMap::<_, Vec<_>>::new();
        // 生成されたラッパーが再公開する名前までは断定しない。
        let mut uncertain: BTreeSet<_> = self.workers.iter().map(|(_, dest)| dest).collect();
        let mut indirect = BTreeSet::new();
        for (from, to, why) in &g.edges {
            if !used.contains(from) {
                continue;
            }
            if script(to) && (why.starts_with("workflow run") || why.starts_with("scripts.")) {
                todo.push((to, "unknown"));
                entries.push(json!({"file":to,"role":"unknown","reason":why,"from":from}));
            }
            if why.starts_with("module ")
                || matches!(
                    why.as_str(),
                    "HTML" | "require" | "import()" | "const import()"
                )
                || why.starts_with("Vite glob")
            {
                outgoing.entry(from).or_default().push(to);
            }
            if matches!(why.as_str(), "require" | "import()" | "const import()")
                || why.starts_with("Vite glob")
                || why.starts_with("generated Worker")
                || why.starts_with("package entry")
            {
                uncertain.insert(to);
            }
        }
        let mut roles = BTreeMap::<&String, Roles>::new();
        while let Some((file, role)) = todo.pop() {
            if roles.entry(file).or_default().insert(role)
                && let Some(next) = outgoing.get(file)
            {
                todo.extend(next.iter().map(|f| (*f, role)));
            }
        }
        for (file, m) in &g.modules {
            if !used.contains(file) {
                continue;
            }
            for key in &m.references {
                if !self
                    .named
                    .get(key)
                    .is_some_and(|refs| refs.iter().any(|(from, _)| from == file))
                {
                    indirect.insert(key);
                }
            }
            uncertain.extend(m.opaque.iter().chain(&m.stars));
            uncertain.extend(m.forwards.values().map(|(f, _)| f));
            uncertain.extend(
                m.references
                    .iter()
                    .filter(|(_, name)| name == "*")
                    .map(|(f, _)| f),
            );
        }
        let source_roles = |f: &String| {
            roles
                .get(f)
                .cloned()
                .unwrap_or_else(|| Roles::from(["unknown"]))
        };
        let mut exports = vec![];
        for (key @ (file, name), refs) in &self.named {
            let Some((_, byte)) = g.modules.get(file).and_then(|m| m.exports.get(name)) else {
                continue;
            };
            let mut origins = Roles::new();
            let mut sources = vec![];
            for (from, line) in refs.iter().filter(|(f, _)| used.contains(f)) {
                let r = source_roles(from);
                origins.extend(&r);
                sources.push(json!({"file":from,"line":line,"roles":r}));
            }
            if sources.is_empty() {
                continue;
            }
            let pkg = &g.manifests[g.owner(file)];
            let defined = source_roles(file);
            let import_roles = origins.clone();
            let local = g.local_use.get(key);
            if local.is_some() {
                origins.extend(&defined);
            }
            let mut class = classification(&origins);
            if class == "testOnly"
                && (!defined.contains("production")
                    || defined.contains("unknown")
                    || pkg["private"] != true
                    || pkg.get("exports").is_some()
                    || pkg.get("bin").is_some()
                    || pkg.get("main").is_some()
                    || g.roots.contains_key(file)
                    || !self.direct.contains(key)
                    || indirect.contains(key)
                    || uncertain.contains(file))
            {
                class = "unknown";
            }
            let line = g.ci_lines[file].partition_point(|n| *n < *byte as usize) + 1;
            exports.push(json!({"file":file,"line":line,"name":name,"classification":class,"definedIn":defined,"importRoles":import_roles,"sources":sources,"localUseLines":local}));
        }
        let mut deps = BTreeMap::<(&str, &str), BTreeSet<(&String, &str)>>::new();
        for (file, name, why) in g
            .imports
            .iter()
            .map(|(f, n)| (f, n, "import"))
            .chain(g.evidence.iter().map(|(f, n, w)| (f, n, *w)))
        {
            if used.contains(file) {
                deps.entry((g.owner(file), name))
                    .or_default()
                    .insert((file, why));
            }
        }
        let mut dependencies = vec![];
        for ((file, name), refs) in deps {
            let Some(group) = [
                "dependencies",
                "devDependencies",
                "peerDependencies",
                "optionalDependencies",
            ]
            .into_iter()
            .find(|group| g.manifests[file][group].get(name).is_some()) else {
                continue;
            };
            let mut origins = Roles::new();
            let mut sources = vec![];
            for (from, why) in refs {
                let r = match why {
                    "script command" if matches!(name, "vitest" | "@playwright/test") => {
                        Roles::from(["test"])
                    }
                    "script command" | "compilerOptions.types" | "imported package" => {
                        Roles::from(["development"])
                    }
                    "Vitest coverage" => Roles::from(["test"]),
                    _ => source_roles(from),
                };
                origins.extend(&r);
                sources.push(json!({"file":from,"reason":why,"roles":r}));
            }
            dependencies.push(json!({"file":file,"name":name,"group":group,"classification":classification(&origins),"sources":sources}));
        }
        json!({"entries":entries,"exports":exports,"dependencies":dependencies})
    }
}
