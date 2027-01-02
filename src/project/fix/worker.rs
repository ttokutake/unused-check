// 非公開アプリの Worker 生成経路とクラスの利用先を別々に検証する。
use super::*;
use oxc_ast::ast::{ArrayExpressionElement, ClassElement, Declaration};

pub(super) fn profile(files: &HashSet<String>) -> bool {
    typed::profile(files)
        && files.contains("wrangler.jsonc")
        && files
            .iter()
            .any(|f| f.starts_with("tests/") && f.ends_with(".test.ts"))
        && files
            .iter()
            .any(|f| f.starts_with("scripts/") && f.ends_with(".mjs"))
}

pub(super) fn inputs(files: &HashSet<String>) -> Result<()> {
    let input = Regex::new(
        r"^(?:(?:src|server|tests|tests/spec|e2e)/[\w.-]+\.(?:ts|tsx|css|qnt)|scripts/[\w-]+\.(?:mjs|py)|data/(?:[\w-]+/)*[\w-]+\.(?:json|md)|docs/[\w-]+\.md|\.github/workflows/[\w-]+\.ya?ml)$",
    )?;
    if !git(&["ls-files", "--others", "-z"])?.is_empty()
        || files.iter().any(|f| {
            !input.is_match(f)
                && !matches!(
                    f.as_str(),
                    "index.html"
                        | "package.json"
                        | "tsconfig.json"
                        | "wrangler.jsonc"
                        | "vite.config.ts"
                        | "playwright.config.ts"
                        | "pnpm-lock.yaml"
                        | "pnpm-workspace.yaml"
                        | "knip.json"
                        | "biome.json"
                        | "renovate.json"
                        | "README.md"
                        | "LICENSE"
                        | ".gitignore"
                        | ".node-version"
                        | ".unused-check-ignore"
                )
        })
    {
        return Err("unsupported Worker input".into());
    }
    Ok(())
}

fn boundary(g: &Graph, used: &BTreeSet<&String>) -> Result<()> {
    if used.len() != g.files.len()
        || !g.ignored.is_empty()
        || !g.directives.is_empty()
        || !g.diagnostics.is_empty()
        || !g.missing.is_empty()
        || !g.untracked_reads.is_empty()
        || g.hints.iter().any(|h| h.kind == "module")
    {
        return Err("incomplete Worker graph".into());
    }
    for (file, _, kind) in &g.warnings {
        match kind.as_str() {
            "dynamic JSX src" | "dynamic JSX href"
                if file.starts_with("src/") && file.ends_with(".tsx") => {}
            "dynamic readFileSync"
                if file.starts_with("scripts/")
                    || file.starts_with("tests/")
                    || file.starts_with("e2e/") => {}
            _ => return Err("unknown Worker reference".into()),
        }
    }
    Ok(())
}

pub(super) fn verify(g: &Graph, used: &BTreeSet<&String>, findings: &[Value]) -> Result<bool> {
    boundary(g, used)?;
    if !findings.is_empty() {
        return Err("unexpected Worker diagnostics".into());
    }
    Ok(false)
}

// 書き込み先と Wrangler の main を照合する。生成コードは固定 import と
// JSON データの挿入だけを許可し、実際のビルドや生成物の存在は仮定しない。
fn generated_entry(writer: &str, output: &str) -> Result<String> {
    let text = read(writer)?;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &text, SourceType::mjs()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    let suffix = Regex::new(
        r"^;\s*export default \{fetch\([\w, ]+\)\{return (\w+)\.fetch\([\w, ]+\)\}\};\s*$",
    )?;
    let mut entry = None;
    for node in sem.nodes().iter() {
        let AstKind::CallExpression(c) = node.kind() else {
            continue;
        };
        if !crate::modules::imported(sem, &c.callee, "node:fs", "writeFileSync") {
            continue;
        }
        let [Argument::StringLiteral(dest), Argument::TemplateLiteral(t)] = c.arguments.as_slice()
        else {
            return Err("dynamic Worker writer".into());
        };
        if dest.value != output
            || entry.is_some()
            || !matches!(sem.nodes().parent_kind(node.id()),AstKind::ExpressionStatement(s) if matches!(sem.nodes().parent_kind(s.node_id.get()),AstKind::Program(_)))
        {
            return Err("conditional Worker output".into());
        }
        let [Expression::CallExpression(json)] = t.expressions.as_slice() else {
            return Err("dynamic Worker wrapper".into());
        };
        if !matches!(&json.callee,Expression::StaticMemberExpression(m) if matches!(&m.object,Expression::Identifier(id) if sem.is_reference_to_global_variable(id)))
            || json.callee.span().source_text(&text) != "JSON.stringify"
            || !matches!(json.arguments.as_slice(), [Argument::Identifier(_)])
        {
            return Err("unknown data insertion".into());
        }
        let first = t.quasis[0].value.raw.as_str();
        let spec = capture(
            first,
            r#"^\s*import\s+\w+\s+from\s+"\.\./(server/[\w-]+\.ts)";"#,
        )
        .ok_or("unknown Worker import")?;
        let prefix = Regex::new(&format!(
            r#"^\s*import\s+\w+\s+from\s+"\.\./{0}";\s*(?:export\s*\{{\s*\w+\s*\}}\s*from\s*"\.\./{0}";\s*)?const\s+\w+\s*=\s*$"#,
            regex::escape(spec)
        ))?;
        let binding =
            capture(first, r"^\s*import\s+(\w+)\s+from").ok_or("missing default binding")?;
        if !prefix.is_match(first)
            || !suffix
                .captures(t.quasis[1].value.raw.as_str())
                .is_some_and(|parts| &parts[1] == binding)
        {
            return Err("unsupported Worker wrapper".into());
        }
        entry = Some(spec.to_owned());
    }
    entry.ok_or_else(|| "missing Worker writer".into())
}

fn settings(g: &Graph) -> Result<String> {
    let pkg = g.manifests.get("package.json").ok_or("missing manifest")?;
    let scripts = &pkg["scripts"];
    let command = Regex::new(
        r"^(?:vite build|vite preview(?: --host 127\.0\.0\.1 --port \d+ --strictPort)?|node (?:scripts/[\w-]+\.mjs|--use-env-proxy --use-system-ca node_modules/vite/bin/vite\.js --port \d+ --strictPort)|tsc --noEmit|vitest run tests|pnpm [\w:-]+|biome ci \.|knip --files|playwright test|quint run tests/[\w/-]+\.qnt[ \w-]*)$",
    )?;
    if pkg["private"] != true
        || pkg["type"] != "module"
        || !pkg.as_object().is_some_and(|m| {
            m.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "private"
                        | "name"
                        | "version"
                        | "type"
                        | "scripts"
                        | "engines"
                        | "packageManager"
                        | "dependencies"
                        | "devDependencies"
                        | "license"
                        | "description"
                )
            })
        })
        || scripts["typecheck"] != "tsc --noEmit"
        || !scripts["test"]
            .as_str()
            .is_some_and(|s| s.split(" && ").any(|p| p == "vitest run tests"))
        || !scripts.as_object().is_some_and(|m| {
            m.values().all(|v| {
                v.as_str()
                    .is_some_and(|s| s.split(" && ").all(|p| command.is_match(p)))
            })
        })
    {
        return Err("unsupported Worker package".into());
    }
    typed::typescript(true, true)?;
    let ts: Value = serde_json::from_str(&read("tsconfig.json")?)?;
    if !ts["include"]
        .as_array()
        .is_some_and(|a| a.contains(&json!("tests")))
    {
        return Err("tests outside typecheck".into());
    }
    let version = Regex::new(r"^[~^]?\d+\.\d+\.\d+$")?;
    for key in ["dependencies", "devDependencies"] {
        if !pkg[key].as_object().is_some_and(|m| {
            m.iter().all(|(dep, v)| {
                matches!(
                    dep.as_str(),
                    "react"
                        | "react-dom"
                        | "vite"
                        | "@vitejs/plugin-react"
                        | "vitest"
                        | "typescript"
                        | "@types/react"
                        | "@types/react-dom"
                        | "@types/node"
                        | "wrangler"
                        | "@playwright/test"
                        | "@biomejs/biome"
                        | "@informalsystems/quint"
                        | "knip"
                ) && v.as_str().is_some_and(|s| version.is_match(s))
            })
        }) {
            return Err("unsupported Worker dependencies".into());
        }
    }
    if g.files.contains("pnpm-workspace.yaml") {
        let safe = Regex::new(
            r#"^(?:minimumReleaseAge(?:Strict|IgnoreMissingTime)?: (?:true|false|\d+)|allowBuilds:|  [\w-]+: false|overrides:|  "[\w@/-]+@[\d.]+>[\w-]+": [\d.]+)$"#,
        )?;
        if !read("pnpm-workspace.yaml")?
            .lines()
            .all(|l| safe.is_match(l))
        {
            return Err("unsupported workspace".into());
        }
    }
    let workflow = g
        .files
        .iter()
        .filter(|f| f.starts_with(".github/workflows/"))
        .map(|f| read(f))
        .collect::<Result<Vec<_>>>()?
        .join("\n");
    if !["pnpm build", "pnpm test", "pnpm typecheck"]
        .iter()
        .all(|cmd| {
            workflow.lines().any(|line| {
                line.trim().trim_start_matches("- ").strip_prefix("run: ") == Some(*cmd)
            })
        })
        || [
            "NODE_OPTIONS",
            "--loader",
            "--import",
            "import(",
            "node -e ",
        ]
        .iter()
        .any(|s| workflow.contains(s))
    {
        return Err("unsupported workflow entry".into());
    }

    let writer = capture(
        scripts["build"].as_str().unwrap_or_default(),
        r"^vite build && node (scripts/[\w-]+\.mjs)$",
    )
    .ok_or("missing Vite build chain")?;
    if !g.roots.contains_key(writer) {
        return Err("untracked writer".into());
    }
    let config: Value = serde_json::from_str(&read("wrangler.jsonc")?)?;
    let output = config["main"].as_str().ok_or("missing Worker main")?;
    if !Regex::new(r"^\.[\w-]+/[\w-]+\.mjs$")?.is_match(output)
        || !config.as_object().is_some_and(|map| {
            map.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "name"
                        | "main"
                        | "compatibility_date"
                        | "workers_dev"
                        | "preview_urls"
                        | "secrets"
                        | "observability"
                        | "durable_objects"
                        | "migrations"
                        | "routes"
                )
            })
        })
        || g.files.contains(output)
    {
        return Err("unsupported Worker main".into());
    }
    let entry = generated_entry(writer, output)?;
    if !g.files.contains(&entry) {
        return Err("untracked Worker entry".into());
    }
    vite(&entry)?;
    Ok(entry)
}

// 開発・本番の入口が一致し、Vite の入力変換やライブラリ化がないことを確認する。
fn vite(entry: &str) -> Result<()> {
    let text = read("vite.config.ts")?;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    let field = crate::modules::field;
    let mut ssr = None;
    let mut config = None;
    for n in sem.nodes().iter() {
        let AstKind::CallExpression(call) = n.kind() else {
            continue;
        };
        if crate::modules::imported(sem, &call.callee, "vite", "build") {
            let [arg] = call.arguments.as_slice() else {
                return Err("unknown build".into());
            };
            let value = arg.as_expression().ok_or("dynamic build")?;
            let opts = field(value, "build").ok_or("unknown build input")?;
            if ssr.is_some()
                || !matches!(value,Expression::ObjectExpression(o) if typed::keys(o,&["configFile","envDir","logLevel","build"]))
                || !matches!(opts,Expression::ObjectExpression(o) if typed::keys(o,&["ssr","write","target"]))
                || !matches!(field(value,"configFile"),Some(Expression::BooleanLiteral(b)) if !b.value)
                || !matches!(field(opts,"ssr"),Some(Expression::StringLiteral(s)) if s.value==entry)
            {
                return Err("Worker SSR entry mismatch".into());
            }
            ssr = Some(n.id());
        }
        if crate::modules::imported(sem, &call.callee, "vite", "defineConfig") {
            let [arg] = call.arguments.as_slice() else {
                return Err("dynamic config".into());
            };
            let value = arg.as_expression().ok_or("unknown config")?;
            if !matches!(
                sem.nodes().parent_kind(n.id()),
                AstKind::ExportDefaultDeclaration(_)
            ) || !matches!(value,Expression::ObjectExpression(o) if typed::keys(o,&["envDir","build","server","plugins"]))
                || !matches!(field(value,"build"),Some(Expression::ObjectExpression(o)) if typed::keys(o,&["manifest"]))
            {
                return Err("unsupported Vite config".into());
            }
            let Some(Expression::ArrayExpression(plugins)) = field(value, "plugins") else {
                return Err("missing plugins".into());
            };
            if !matches!(plugins.elements.as_slice(),[react,ArrayExpressionElement::ObjectExpression(plugin)] if react.span().source_text(&text)=="react()" && typed::keys(plugin,&["name","configureServer"]) && plugin.properties.len()==2)
            {
                return Err("unsupported input plugin".into());
            }
            config = Some(plugins.elements[1].span());
        }
    }
    let plugin = config.ok_or("no Worker plugin")?;
    let build = ssr.ok_or("no SSR build")?;
    // 開発フック内の直接ビルド、またはフックが呼ぶ関数のビルドに限る。
    let linked = plugin.contains_inclusive(sem.nodes().kind(build).span()) ||
        sem.nodes().ancestor_kinds(build).any(|kind| {
            let AstKind::Function(fun)=kind else { return false; };
            let Some(id)=&fun.id else {return false;};
            sem.nodes().iter().any(|n| matches!(n.kind(), AstKind::CallExpression(c)
                if plugin.contains_inclusive(c.span)
                && matches!(&c.callee,Expression::Identifier(i) if sem.scoping().get_reference(i.reference_id()).symbol_id()==Some(id.symbol_id()))))
        });
    if !linked || !text.contains("import react from \"@vitejs/plugin-react\"") {
        return Err("unverified Worker configuration".into());
    }
    Ok(())
}

fn calls(text: &str, name: &str, exported: bool) -> Result<(String, usize, Vec<usize>)> {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    if !parsed.diagnostics.is_empty()
        || !built.diagnostics.is_empty()
        || ["generated", "declare ", "@", "import.meta"]
            .iter()
            .any(|s| text.contains(s))
    {
        return Err("unsupported class module".into());
    }
    let mut class = None;
    let mut start = None;
    let mut scopes = vec![];
    for stmt in &parsed.program.body {
        let (func, public) = match stmt {
            Statement::ExportDeclaration(d) => match &d.declaration {
                Declaration::ClassDeclaration(c)
                    if class.is_none() && c.decorators.is_empty() && c.heritage.is_none() =>
                {
                    class = c.id.as_ref().map(|id| id.name.to_string());
                    for el in &c.body.body {
                        if let ClassElement::MethodDefinition(m) = el
                            && !m.r#static
                            && m.decorators.is_empty()
                            && let Some(body) = &m.value.body
                        {
                            scopes.push(body.span)
                        }
                    }
                    continue;
                }
                Declaration::FunctionDeclaration(f) => (f, true),
                _ => return Err("unknown class export".into()),
            },
            Statement::FunctionDeclaration(f) => (f, false),
            Statement::ExportDefaultDeclaration(_) => return Err("public default".into()),
            _ => continue,
        };
        if func.id.as_ref().is_some_and(|id| id.name == name) {
            if start.is_some()
                || public != exported
                || func.r#async
                || func.generator
                || func.body.is_none()
                || !stmt.span().source_text(text).starts_with(&format!(
                    "{}function {name}(",
                    if public { "export " } else { "" }
                ))
            {
                return Err("ambiguous helper".into());
            }
            start = Some(stmt.span().start as usize)
        }
    }
    Ok((
        class.ok_or("missing retained class")?,
        start.ok_or("missing helper")?,
        local_calls(&built.semantic, text, name, &scopes)?,
    ))
}

fn consumers(g: &Graph, entry: &str, target: &str, name: &str, class: &str) -> Result<()> {
    let mut worker = false;
    let mut tested = false;
    let dynamic = Regex::new(r"\b(?:eval|Function)\b|import\s*\.\s*meta\s*(?:\[|\.\s*resolve)")?;
    let glob = Regex::new(r#"^import\.meta\.glob(?:<\w+>)?\("\.\./data/[\w/*-]+\.json""#)?;
    let tool = Regex::new(r#"^require\.resolve\("(?:@?[\w-]+/)+[\w.-]+",?\)$"#)?;
    for (from, to, kind) in &g.edges {
        if to == target
            && !(kind == "Markdown link" && from.ends_with(".md"))
            && (!(from == entry || from.starts_with("tests/"))
                || !kind.starts_with("module .")
                || !kind.ends_with(".ts (import)"))
        {
            return Err("indirect class consumer".into());
        }
    }
    for f in &g.files {
        let text = read(f)?;
        if f.ends_with(".py")
            && (text.contains(target)
                || text.contains(".ts\"")
                || text.contains(".ts'")
                || text.contains("subprocess"))
        {
            return Err("unknown generator".into());
        }
        if f != target && text.contains(name) {
            return Err("possible external helper reference".into());
        }
        if !script(f) {
            continue;
        }
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &text, SourceType::from_path(f)?).parse();
        let built = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program);
        let sem = &built.semantic;
        if !parsed.diagnostics.is_empty()
            || !built.diagnostics.is_empty()
            || dynamic.is_match(&text)
            || parsed.program.body.iter().any(|stmt| {
                matches!(
                    stmt,
                    Statement::ExportAllDeclaration(_)
                        | Statement::ExportNamedDeclaration(_)
                        | Statement::ExportFromDeclaration(_)
                )
            })
        {
            return Err("unknown Worker consumer".into());
        }
        for n in sem.nodes().iter() {
            match n.kind() {
                AstKind::ImportSpecifier(i) if i.imported.name() == name => {
                    return Err("external consumer".into());
                }
                AstKind::ImportNamespaceSpecifier(_) => return Err("namespace consumer".into()),
                AstKind::ImportExpression(i)
                    if !f.starts_with("tests/")
                        || !matches!(&i.source,Expression::StringLiteral(s) if s.value.as_str().is_some_and(|p|p.starts_with("../") && p.ends_with(".ts") && &p[3..]!=target && g.files.contains(&p[3..]))) =>
                {
                    return Err("dynamic Worker import".into());
                }
                AstKind::StaticMemberExpression(m)
                    if m.property.name == "glob"
                        && !matches!(sem.nodes().parent_kind(n.id()),AstKind::CallExpression(c) if glob.is_match(c.span.source_text(&text))) =>
                {
                    return Err("unknown glob".into());
                }
                AstKind::IdentifierReference(id) if id.name == "require" => {
                    let mut ancestors = sem.nodes().ancestor_kinds(n.id());
                    if !matches!((ancestors.next(),ancestors.next()),(Some(AstKind::StaticMemberExpression(_)),Some(AstKind::CallExpression(c))) if tool.is_match(c.span.source_text(&text).trim()))
                    {
                        return Err("unknown require".into());
                    }
                }
                AstKind::ImportSpecifier(i)
                    if i.imported.name() == "createRequire" && i.local.name != "createRequire" =>
                {
                    return Err("aliased loader".into());
                }
                AstKind::IdentifierReference(id) if id.name == "createRequire" => {
                    let AstKind::CallExpression(c) = sem.nodes().parent_kind(n.id()) else {
                        return Err("unknown loader".into());
                    };
                    let raw = c
                        .span
                        .source_text(&text)
                        .split_whitespace()
                        .collect::<String>();
                    let bound = matches!(sem.nodes().parent_kind(c.node_id.get()), AstKind::VariableDeclarator(d)
                        if matches!(&d.id,oxc_ast::ast::BindingPattern::BindingIdentifier(id) if id.name=="require"));
                    if !crate::modules::imported(sem, &c.callee, "node:module", "createRequire") {
                        return Err("unknown loader binding".into());
                    }
                    if !(bound && raw == "createRequire(import.meta.url)")
                        && !matches!(sem.nodes().parent_kind(c.node_id.get()),AstKind::CallExpression(parent) if parent.span.source_text(&text).split_whitespace().collect::<String>().replace(",)",")")=="createRequire(require.resolve(\"wrangler/package.json\"))(\"miniflare\")")
                    {
                        return Err("unknown loader source".into());
                    }
                }
                AstKind::NewExpression(c) => {
                    for (from, to, kind) in &g.edges {
                        if from != f || to != target {
                            continue;
                        }
                        if let Some(spec) = kind
                            .strip_prefix("module ")
                            .and_then(|s| s.strip_suffix(" (import)"))
                            && crate::modules::imported(sem, &c.callee, spec, class)
                        {
                            worker |= f == entry;
                            tested |= f.starts_with("tests/")
                                && f.ends_with(".test.ts")
                                && g.roots.contains_key(f);
                        }
                    }
                }
                _ => (),
            }
        }
    }
    if !worker || !tested {
        return Err("missing Worker or test construction".into());
    }
    Ok(())
}

pub(super) fn run(
    g: &Graph,
    used: &BTreeSet<&String>,
    findings: &[Value],
    ignores: &[Value],
    apply: bool,
) -> Result<bool> {
    boundary(g, used)?;
    if !ignores.is_empty() {
        return Err("protected Worker inputs".into());
    }
    if findings.is_empty() {
        println!("{}", json!({"changes":[],"applied":false}));
        return Ok(false);
    }
    let [item] = findings else {
        return Err("expected one Worker export".into());
    };
    let target = item["file"].as_str().ok_or("missing file")?;
    let name = item["detail"].as_str().ok_or("missing name")?;
    if item["category"] != "exports"
        || item["usedLocally"] != true
        || !flat_source(target, "server/")
        || !target.ends_with(".ts")
        || !g.files.contains(target)
        || g.roots.contains_key(target)
        || g.hints.iter().any(|h| h.matches(target))
        || g.writes
            .keys()
            .any(|(dest, writer, _)| dest == target || writer == target)
    {
        return Err("protected Worker export".into());
    }
    let entry = settings(g)?;
    if target == entry {
        return Err("Worker entry".into());
    }
    let before = read(target)?;
    let (class, start, refs) = calls(&before, name, true)?;
    if !read(&entry)?.contains("export default") || !g.roots.contains_key("vite.config.ts") {
        return Err("missing Worker default".into());
    }
    consumers(g, &entry, target, name, &class)?;
    let (after, byte) = edit_helper(&before, |text, public| {
        if public {
            return Ok((start, refs.clone()));
        }
        let (retained, pos, uses) = calls(text, name, false)?;
        if class != retained {
            return Err("class changed".into());
        }
        Ok((pos, uses))
    })?;
    super::super::analyze(
        g.files.clone(),
        &["--ci".into()],
        Some(Mode::Trial(target.into(), after.clone())),
    )?;
    if apply {
        if !clean(&g.files)? || read(target)? != before {
            return Err("Worker inputs changed".into());
        }
        replace(target, &before, &after)?;
        if read(target)? != after {
            return Err("unexpected written declaration".into());
        }
        super::super::analyze(
            g.files.clone(),
            &["--ci".into()],
            Some(Mode::Verify(vec![])),
        )?;
    }
    println!(
        "{}",
        json!({"applied":apply,"changes":[{"action":"remove-export","file":target,"reason":"private Worker and tests construct retained class, direct method calls only","entry":entry,"class":class,"localUseLines":item["localUseLines"],"edits":[{"name":name,"line":item["line"],"byte":byte,"remove":"export "}]}]})
    );
    Ok(false)
}
