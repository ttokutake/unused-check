// 非公開 React アプリ専用。実行時の値、ファイル削除、従来の修正経路には適用しない。
use super::*;

pub(super) fn profile(files: &HashSet<String>) -> bool {
    ["index.html", "tsconfig.json", "vite.config.ts"]
        .iter()
        .all(|f| files.contains(*f))
}

pub(super) fn inputs(files: &HashSet<String>) -> Result<()> {
    let allowed = Regex::new(
        r"^(?:(?:src|server|e2e)/[\w.-]+\.tsx?|src/[\w-]+\.css|(?:docs/)?[\w-]+\.md|\.github/workflows/[\w.-]+\.ya?ml|[\w-]+\.js)$",
    )?;
    for f in files.iter().collect::<BTreeSet<_>>() {
        if !allowed.is_match(f)
            && !matches!(
                f.as_str(),
                "index.html"
                    | "package.json"
                    | "tsconfig.json"
                    | "vite.config.ts"
                    | "playwright.config.ts"
                    | "pnpm-lock.yaml"
                    | "pnpm-workspace.yaml"
                    | ".gitignore"
                    | ".gitattributes"
                    | ".node-version"
                    | ".unused-check-ignore"
                    | "LICENSE"
                    | "public/_headers"
                    | "biome.json"
                    | "renovate.json"
                    | "wrangler.jsonc"
            )
        {
            return Err("unsupported React project input".into());
        }
    }
    if files.contains(".gitattributes") && read(".gitattributes")?.trim() != "* text=auto eol=lf" {
        return Err("unsupported Git attributes".into());
    }
    if !git(&["ls-files", "--others", "-z"])?.is_empty() {
        return Err("untracked React project input".into());
    }
    Ok(())
}

fn settings(g: &Graph) -> Result<()> {
    let pkg = g.manifests.get("package.json").ok_or("missing package")?;
    let scripts = &pkg["scripts"];
    // 認識できるコマンドと、定義済みスクリプトの連結だけを許可する。
    let command = Regex::new(
        r#"^(?:vite(?: build| preview)?|tsc --noEmit|biome ci \.|knip --files|playwright test|vitest run(?: (?:src|server|\.[a-z]+\.test\.ts|--coverage|--exclude "\*\*/\*\.[a-z]+\.test\.ts"))*)$"#,
    )?;
    let version = Regex::new(r"^[~^]?\d+\.\d+\.\d+$")?;
    if pkg["private"] != true
        || pkg["type"] != "module"
        || !pkg.as_object().is_some_and(|o| {
            o.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "name"
                        | "version"
                        | "private"
                        | "type"
                        | "packageManager"
                        | "scripts"
                        | "dependencies"
                        | "devDependencies"
                        | "license"
                        | "description"
                )
            })
        })
        || scripts["build"] != "vite build"
        || scripts["typecheck"] != "tsc --noEmit"
        || !scripts.as_object().is_some_and(|m| {
            m.values().all(|v| {
                v.as_str().is_some_and(|s| {
                    command.is_match(s)
                        || s.split(" && ").all(|part| {
                            let Some(child) = part.strip_prefix("pnpm ") else {
                                return false;
                            };
                            matches!(
                                child,
                                "lint" | "typecheck" | "check:files" | "test" | "build"
                            ) && m
                                .get(child)
                                .and_then(Value::as_str)
                                .is_some_and(|c| command.is_match(c))
                        })
                })
            })
        })
        || !pkg["dependencies"]
            .as_object()
            .is_some_and(|m| m.len() == 2 && m.contains_key("react") && m.contains_key("react-dom"))
        || !pkg["devDependencies"].as_object().is_some_and(|m| {
            ["vite", "typescript", "@vitejs/plugin-react"]
                .iter()
                .all(|k| m.contains_key(*k))
                && m.keys().all(|k| {
                    matches!(
                        k.as_str(),
                        "vite"
                            | "typescript"
                            | "@vitejs/plugin-react"
                            | "@types/react"
                            | "@types/react-dom"
                            | "@types/node"
                            | "vitest"
                            | "@vitest/coverage-v8"
                            | "@playwright/test"
                            | "@biomejs/biome"
                            | "knip"
                    ) || g
                        .imports
                        .iter()
                        .any(|(file, spec)| file.starts_with("server/") && spec == k)
                })
        })
        || ["dependencies", "devDependencies"].iter().any(|k| {
            pkg[k]
                .as_object()
                .unwrap()
                .values()
                .any(|v| !v.as_str().is_some_and(|s| version.is_match(s)))
        })
    {
        return Err("unsupported private React package or scripts".into());
    }
    let ts: Value = serde_json::from_str(&read("tsconfig.json")?)?;
    let o = &ts["compilerOptions"];
    if !ts.as_object().is_some_and(|m| m.len() == 2)
        || !ts["include"].as_array().is_some_and(|a| {
            a.contains(&json!("src"))
                && a.iter()
                    .all(|s| matches!(s.as_str(), Some("src" | "server" | "e2e" | "*.config.ts")))
        })
        || o["strict"] != true
        || o["noEmit"] != true
        || o["module"] != "ESNext"
        || o["moduleResolution"] != "Bundler"
        || o["jsx"] != "react-jsx"
        || !o.as_object().is_some_and(|m| {
            m.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "strict"
                        | "noEmit"
                        | "target"
                        | "lib"
                        | "module"
                        | "moduleResolution"
                        | "jsx"
                        | "types"
                        | "skipLibCheck"
                        | "allowImportingTsExtensions"
                )
            })
        })
        || o.get("types").is_some_and(|v| {
            !v.as_array()
                .is_some_and(|a| a.iter().all(|x| x == "vite/client" || x == "node"))
        })
    {
        return Err("unsupported TypeScript boundary".into());
    }
    if g.files.contains("pnpm-workspace.yaml") {
        let simple =
            Regex::new(r"^minimumReleaseAge(?:Strict|IgnoreMissingTime)?: (?:\d+|true|false)$")?;
        if !read("pnpm-workspace.yaml")?
            .lines()
            .all(|s| simple.is_match(s))
        {
            return Err("unsupported workspace".into());
        }
    }
    Ok(())
}

fn keys(object: &oxc_ast::ast::ObjectExpression, allowed: &[&str]) -> bool {
    use oxc_ast::ast::ObjectPropertyKind;
    let mut seen = BTreeSet::new();
    object.properties.iter().all(|p| {
        let key = match p {
            ObjectPropertyKind::ObjectProperty(prop) => &prop.key,
            ObjectPropertyKind::MethodProperty(m)
                if m.kind == oxc_ast::ast::ObjectMethodKind::Method =>
            {
                &m.key
            }
            _ => return false,
        };
        let oxc_ast::ast::PropertyKey::StaticIdentifier(id) = key else {
            return false;
        };
        allowed.contains(&id.name.as_str()) && seen.insert(id.name.as_str())
    })
}

// 開発サーバー用のファクトリは静的な戻り値だけを許可する。
fn server_plugin(text: &str, name: &str) -> bool {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::ts()).parse();
    parsed.program.body.iter().any(|stmt| {
        let Statement::ExportDeclaration(d) = stmt else {
            return false;
        };
        let oxc_ast::ast::Declaration::FunctionDeclaration(f) = &d.declaration else {
            return false;
        };
        if f.id.as_ref().is_none_or(|id| id.name != name)
            || f.r#async
            || f.generator
            || !f.params.items.is_empty()
        {
            return false;
        }
        let Some(body) = &f.body else { return false };
        let [Statement::ReturnStatement(ret)] = body.statements.as_slice() else {
            return false;
        };
        let Some(Expression::ObjectExpression(o)) = &ret.argument else {
            return false;
        };
        keys(o, &["name", "configureServer", "configurePreviewServer"])
    })
}

fn output_only(
    object: &oxc_ast::ast::ObjectExpression,
    sem: &oxc_semantic::Semantic,
    text: &str,
) -> bool {
    use oxc_ast::ast::ObjectPropertyKind;
    if !object.properties.iter().all(|p| match p {
        ObjectPropertyKind::ObjectProperty(p) => {
            let Expression::StringLiteral(s) = &p.value else {
                return false;
            };
            p.key.is_specific_static_name("name")
                || (p.key.is_specific_static_name("apply") && s.value == "build")
                || (p.key.is_specific_static_name("enforce") && s.value == "post")
        }
        ObjectPropertyKind::MethodProperty(m) => m.key.is_specific_static_name("generateBundle"),
        _ => false,
    }) {
        return false;
    }
    let mut emitted = false;
    for n in sem.nodes().iter() {
        let AstKind::CallExpression(call) = n.kind() else {
            continue;
        };
        if !object.span.contains_inclusive(call.span) {
            continue;
        }
        let callee = call.callee.span().source_text(text);
        if callee == "this.emitFile" {
            let Some(asset) = call.arguments.first().and_then(Argument::as_expression) else {
                return false;
            };
            if call.arguments.len() != 1
                || !matches!(crate::modules::field(asset,"type"),Some(Expression::StringLiteral(s)) if s.value=="asset")
            {
                return false;
            }
            emitted = true;
        } else if callee.starts_with("this.") {
            return false;
        }
    }
    emitted
}

fn config(g: &Graph) -> Result<()> {
    use oxc_ast::ast::{ArrayExpressionElement, ExportDefaultDeclarationKind};
    let text = read("vite.config.ts")?;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    let mut servers = BTreeSet::new();
    let mut react = false;
    let mut define = false;
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(d) => {
                let raw = stmt.span().source_text(&text);
                match d.source.value.as_str().unwrap_or_default() {
                    "@vitejs/plugin-react" if raw.starts_with("import react from ") => react = true,
                    "vite" | "vitest/config"
                        if raw.starts_with("import { defineConfig } from ") =>
                    {
                        define = true
                    }
                    "node:crypto" | "node:fs" => (),
                    path if path.starts_with("./server/")
                        && path.ends_with(".ts")
                        && g.files.contains(&path[2..]) =>
                    {
                        let name = capture(raw, r"^import \{ (\w+) \} from ")
                            .ok_or("unknown plugin binding")?;
                        if !server_plugin(&read(&path[2..])?, name) {
                            return Err("unknown server plugin".into());
                        }
                        servers.insert(format!("{name}()"));
                    }
                    _ => return Err("unknown config import".into()),
                }
            }
            Statement::ExportDefaultDeclaration(d) => {
                let ExportDefaultDeclarationKind::CallExpression(c) = &d.declaration else {
                    return Err("unsupported Vite config".into());
                };
                let Some(Expression::ObjectExpression(obj)) =
                    c.arguments.first().and_then(Argument::as_expression)
                else {
                    return Err("dynamic config".into());
                };
                if !define
                    || stmt.span().end as usize != text.trim_end().len()
                    || c.callee.span().source_text(&text) != "defineConfig"
                    || c.arguments.len() != 1
                    || !keys(obj, &["plugins", "test"])
                {
                    return Err("unsupported Vite settings".into());
                }
                let value = c.arguments[0].as_expression().unwrap();
                if let Some(test) = crate::modules::field(value, "test")
                    && (!matches!(test,Expression::ObjectExpression(t) if keys(t,&["coverage"]))
                        || !matches!(crate::modules::field(test,"coverage"),Some(Expression::ObjectExpression(cov)) if keys(cov,&["include","exclude","reporter","thresholds"])))
                {
                    return Err("unsupported test config".into());
                }
                let Expression::ArrayExpression(plugins) =
                    crate::modules::field(value, "plugins").ok_or("missing plugins")?
                else {
                    return Err("dynamic plugins".into());
                };
                for item in &plugins.elements {
                    let raw = item.span().source_text(&text);
                    if raw == "react()" && react {
                        react = false;
                        continue;
                    }
                    if servers.remove(raw) {
                        continue;
                    }
                    // 出力段階だけのフック。入力変換・解決・設定の差し替えは拒否する。
                    if let ArrayExpressionElement::ObjectExpression(o) = item
                        && keys(o, &["name", "apply", "enforce", "generateBundle"])
                        && o.properties.len() == 4
                        && output_only(o, sem, &text)
                        && !raw.contains("src/")
                    {
                        continue;
                    }
                    return Err("unsupported Vite plugin".into());
                }
                if !react
                    && plugins
                        .elements
                        .iter()
                        .any(|p| p.span().source_text(&text) == "react()")
                    && servers.is_empty()
                {
                    return Ok(());
                }
            }
            _ => return Err("unsupported Vite statement".into()),
        }
    }
    Err("missing React config".into())
}

fn reachable(g: &Graph, target: &str) -> Result<()> {
    let html = read("index.html")?;
    let entry = capture(
        &html,
        r#"<script type="module" src="/(src/[\w-]+\.tsx)"></script>"#,
    )
    .ok_or("missing TSX entry")?;
    if !Regex::new(r#"(?ix)\A(?:\s|<!doctype\s+html>|<html(?:\s+lang="[a-z-]+")?>|</?(?:head|body)>|<meta\s+(?:charset="utf-8"|name="(?:viewport|theme-color)"\s+content="[^"<>]+")\s*/?>|<title>[^<]*</title>|<div\s+id="root"></div>)*<script\s+type="module"\s+src="/src/[a-z0-9_-]+\.tsx"></script>(?:\s|</(?:body|html)>)*\z"#)?.is_match(&html)
        || !g
            .edges
            .contains(&("index.html".into(), entry.into(), "HTML".into()))
        || g.roots.contains_key(target)
    {
        return Err("unknown entry".into());
    }
    let main = read(entry)?;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &main, SourceType::tsx()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    if !sem.nodes().iter().any(|n| {
        let AstKind::CallExpression(c) = n.kind() else {
            return false;
        };
        let Expression::StaticMemberExpression(m) = &c.callee else {
            return false;
        };
        let Expression::CallExpression(root) = &m.object else {
            return false;
        };
        m.property.name == "render"
            && crate::modules::imported(sem, &root.callee, "react-dom/client", "createRoot")
    }) {
        return Err("missing React mount".into());
    }
    let mut seen = BTreeSet::from([entry]);
    loop {
        let count = seen.len();
        for (from, to, reason) in &g.edges {
            let direct = reason.starts_with("module ./")
                && (reason.ends_with("(types)") || reason.ends_with("(import)"));
            if to == target && !direct {
                return Err("indirect consumer".into());
            }
            if direct && seen.contains(from.as_str()) {
                seen.insert(to);
            }
        }
        if seen.len() == count {
            break;
        }
    }
    if !seen.contains(target) {
        return Err("no static app path".into());
    }
    Ok(())
}

fn bindings(text: &str, name: &str) -> Result<usize> {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    if !parsed.diagnostics.is_empty()
        || !built.diagnostics.is_empty()
        || !parsed.program.comments.is_empty()
        || !parsed.program.body.iter().skip(1).any(|stmt| {
            matches!(stmt, Statement::ExportDeclaration(_))
                && stmt
                    .span()
                    .source_text(text)
                    .starts_with("export function ")
        })
        || sem
            .nodes()
            .iter()
            .filter(|n| matches!(n.kind(),AstKind::BindingIdentifier(id) if id.name==name))
            .count()
            != 1
    {
        return Err("ambiguous binding or missing runtime export".into());
    }
    let sym = sem
        .scoping()
        .get_root_binding(name.into())
        .ok_or("missing type binding")?;
    if sem.symbol_references(sym).any(|r| !r.is_type()) {
        return Err("non-type reference".into());
    }
    let refs = sem.symbol_references(sym).count();
    if refs == 0 || text.matches(name).count() != refs + 1 {
        return Err("unproven local uses".into());
    }
    Ok(refs)
}

fn complete(g: &Graph, used: &BTreeSet<&String>) -> Result<()> {
    if used.len() != g.files.len()
        || !g.diagnostics.is_empty()
        || !g.ignored.is_empty()
        || !g.missing.is_empty()
        || !g.writes.is_empty()
        || !g.untracked_reads.is_empty()
        || !g.directives.is_empty()
    {
        return Err("incomplete or excluded inputs".into());
    }
    // URL と画像の実行時参照は型を消費しない。テストからの読み出しは dist のみ。
    let output_read = Regex::new(r"readFileSync\(`dist/\$\{[a-zA-Z_]\w*\}`\)")?;
    for (file, line, kind) in &g.warnings {
        match kind.as_str() {
            "dynamic URL" | "dynamic JSX src" => (),
            "dynamic readFileSync"
                if file.starts_with("e2e/")
                    && read(file)?
                        .lines()
                        .nth(line.saturating_sub(1))
                        .is_some_and(|s| {
                            s.matches("readFileSync").count() == 1 && output_read.is_match(s)
                        }) => {}
            _ => return Err("unproven dynamic reference".into()),
        }
    }
    Ok(())
}

pub(super) fn verify(g: &Graph, used: &BTreeSet<&String>, findings: &[Value]) -> Result<bool> {
    complete(g, used)?;
    if !findings.is_empty() {
        return Err("unexpected findings after type edit".into());
    }
    Ok(false)
}

pub(super) fn run(
    g: &Graph,
    used: &BTreeSet<&String>,
    findings: &[Value],
    ignores: &[Value],
    apply: bool,
) -> Result<bool> {
    if findings.is_empty() && ignores.is_empty() && g.ignored.is_empty() && g.directives.is_empty()
    {
        println!("{}", json!({"applied":false,"changes":[]}));
        return Ok(false);
    }
    let [item] = findings else {
        return Err("requires exactly one type candidate".into());
    };
    if item["category"] != "types" || item["usedLocally"] != true || !ignores.is_empty() {
        return Err("requires a single unignored local type".into());
    }
    let target = item["file"].as_str().ok_or("missing file")?;
    let name = item["detail"].as_str().ok_or("missing type")?;
    if g.hints.iter().any(|h| h.matches(target))
        || g.files.contains(&format!("{target}x"))
        || !source(target)
        || !target.ends_with(".ts")
        || !g.files.contains(target)
    {
        return Err("unsupported type location".into());
    }
    complete(g, used)?;
    settings(g)?;
    config(g)?;
    reachable(g, target)?;
    let indirect = Regex::new(r"\bdeclare\s+module|import\.meta\.glob")?;
    for f in &g.files {
        let text = read(f)?;
        if script(f) {
            let alloc = Allocator::default();
            let parsed = Parser::new(&alloc, &text, SourceType::from_path(f)?).parse();
            for stmt in &parsed.program.body {
                match stmt {
                    Statement::ExportAllDeclaration(_)
                    | Statement::ExportFromDeclaration(_)
                    | Statement::ExportNamedDeclaration(_) => return Err("indirect export".into()),
                    Statement::ImportDeclaration(d)
                        if d.specifiers.iter().flatten().any(|spec| {
                            matches!(
                                spec,
                                oxc_ast::ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(
                                    _
                                )
                            )
                        }) =>
                    {
                        return Err("namespace consumer".into());
                    }
                    _ => (),
                }
            }
        }
        if (f != target && text.contains(name)) || (script(f) && indirect.is_match(&text)) {
            return Err("possible external type consumer".into());
        }
    }
    let before = read(target)?;
    if capture(
        &before,
        r"^export type ([a-zA-Z_]\w*) = \{(?:\s*\w+: (?:number|boolean|string);?)+\s*\};",
    ) != Some(name)
        || [
            "import",
            "declare",
            "export default",
            "export {",
            "generated",
            "@",
        ]
        .iter()
        .any(|s| before.contains(s))
    {
        return Err("unsupported type declaration".into());
    }
    let after = &before["export".len()..];
    if bindings(&before, name)? != bindings(after, name)? {
        return Err("type references changed".into());
    }
    super::super::analyze(
        g.files.clone(),
        &["--ci".into()],
        Some(Mode::Trial(target.into(), after.into())),
    )?;
    if apply {
        if !clean(&g.files)? || read(target)? != before {
            return Err("inputs changed".into());
        }
        replace(target, &before, after)?;
        if read(target)? != after {
            return Err("unexpected written type".into());
        }
        super::super::analyze(
            g.files.clone(),
            &["--ci".into()],
            Some(Mode::Verify(vec![])),
        )?;
    }
    println!(
        "{}",
        json!({"applied":apply,"changes":[{"file":target,"action":"remove-export","reason":"private React entry, type-only local references, retained runtime export","edits":[{"name":name,"line":1,"byte":0,"remove":"export"}],"localUseLines":item["localUseLines"]}]})
    );
    Ok(false)
}
