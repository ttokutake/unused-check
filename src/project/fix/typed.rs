// 非公開 React アプリ専用。型と開発サーバーの補助関数を検証する。
mod server;
use super::*;

pub(super) fn profile(files: &HashSet<String>) -> bool {
    ["index.html", "tsconfig.json", "vite.config.ts"]
        .iter()
        .all(|f| files.contains(*f))
}

pub(super) fn inputs(files: &HashSet<String>) -> Result<()> {
    if !git(&["ls-files", "--others", "-z"])?.is_empty() {
        return Err("untracked React project input".into());
    }
    layout(files)
}

fn layout(files: &HashSet<String>) -> Result<()> {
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
    Ok(())
}

fn settings(g: &Graph, helper: bool) -> Result<()> {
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
    typescript(helper, false)?;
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

pub(super) fn typescript(helper: bool, worker: bool) -> Result<()> {
    let ts: Value = serde_json::from_str(&read("tsconfig.json")?)?;
    let o = &ts["compilerOptions"];
    if helper
        && !ts["include"].as_array().is_some_and(|a| {
            ["server", "*.config.ts"]
                .iter()
                .all(|s| a.contains(&json!(s)))
        })
    {
        return Err("server outside typecheck".into());
    }
    if !ts.as_object().is_some_and(|m| m.len() == 2)
        || !ts["include"].as_array().is_some_and(|a| {
            a.contains(&json!("src"))
                && a.iter().all(|s| {
                    (worker && s == "tests")
                        || matches!(s.as_str(), Some("src" | "server" | "e2e" | "*.config.ts"))
                })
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
    Ok(())
}

pub(super) fn keys(object: &oxc_ast::ast::ObjectExpression, allowed: &[&str]) -> bool {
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

fn config(g: &Graph, helper: Option<(&str, &str)>) -> Result<()> {
    use oxc_ast::ast::{ArrayExpressionElement, ExportDefaultDeclarationKind};
    let text = read("vite.config.ts")?;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    let mut servers = BTreeSet::new();
    if let Some((target, entry)) = helper {
        servers.insert(server::middleware(
            &parsed.program,
            sem,
            &text,
            target,
            entry,
        )?);
    }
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
                    "node:crypto" | "node:fs" if helper.is_none() => (),
                    "node:stream" if helper.is_some() => (),
                    "vite" if helper.is_some() && d.import_kind.is_type() => (),
                    path if path.starts_with("./server/")
                        && path.ends_with(".ts")
                        && g.files.contains(&path[2..]) =>
                    {
                        let name = capture(raw, r"^import \{ (\w+) \} from ")
                            .ok_or("unknown plugin binding")?;
                        if helper.is_some() {
                            continue;
                        }
                        if !server_plugin(&read(&path[2..])?, name) {
                            return Err("unknown server plugin".into());
                        }
                        servers.insert(format!("{name}()"));
                    }
                    _ => return Err("unknown config import".into()),
                }
            }
            Statement::FunctionDeclaration(_) | Statement::VariableDeclaration(_)
                if helper.is_some() => {}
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
                    || !keys(
                        obj,
                        if helper.is_some() {
                            &["plugins", "test", "server", "preview"]
                        } else {
                            &["plugins", "test"]
                        },
                    )
                {
                    return Err("unsupported Vite settings".into());
                }
                let value = c.arguments[0].as_expression().unwrap();
                for key in ["server", "preview"] {
                    if let Some(options) = crate::modules::field(value, key)
                        && (!matches!(options,Expression::ObjectExpression(o) if keys(o,&["host","cors"]))
                            || !matches!(crate::modules::field(options,"host"),Some(Expression::StringLiteral(s)) if s.value=="127.0.0.1")
                            || !matches!(crate::modules::field(options,"cors"),Some(Expression::BooleanLiteral(b)) if !b.value))
                    {
                        return Err("unknown server settings".into());
                    }
                }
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
                    if helper.is_none()
                        && let ArrayExpressionElement::ObjectExpression(o) = item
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

fn mount(g: &Graph, target: &str) -> Result<String> {
    let html = read("index.html")?;
    let entry = capture(
        &html,
        r#"<script type="module" src="/(src/[\w-]+\.tsx)"></script>"#,
    )
    .ok_or("missing TSX entry")?;
    if !Regex::new(r#"(?ix)\A(?:\s|<!doctype\s+html>|<html(?:\s+lang="[a-z-]+")?>|</?(?:head|body)>|<meta\s+(?:charset="utf-8"|http-equiv="Content-Security-Policy"\s+content="img-src\s+'self'\s+https:"|name="(?:viewport|theme-color)"\s+content="[^"<>]+")\s*/?>|<title>[^<]*</title>|<div\s+id="root"></div>)*<script\s+type="module"\s+src="/src/[a-z0-9_-]+\.tsx"></script>(?:\s|</(?:body|html)>)*\z"#)?.is_match(&html)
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
    Ok(entry.to_owned())
}

fn reachable(g: &Graph, target: &str) -> Result<()> {
    let path = mount(g, target)?;
    let entry = path.as_str();
    // サーバー側の到達性は HTML の import とは別に、設定と単体テストから確認する。
    if target.starts_with("server/") {
        return Ok(());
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

fn complete(g: &Graph, used: &BTreeSet<&String>, server: bool, isolated: usize) -> Result<()> {
    if used.len() + isolated != g.files.len()
        || !g.diagnostics.is_empty()
        || !g.ignored.is_empty()
        || !g.missing.is_empty()
        || !g.writes.is_empty()
        || !g.untracked_reads.is_empty()
        || !g.directives.is_empty()
    {
        return Err("incomplete or excluded inputs".into());
    }
    // URL・画像と通常の外部リンクはモジュールの import と分ける。テストの読み出しは dist のみ。
    let output_read = Regex::new(r"readFileSync\(`dist/\$\{[a-zA-Z_]\w*\}`\)")?;
    for (file, line, kind) in &g.warnings {
        match kind.as_str() {
            "dynamic URL" | "dynamic JSX src" => (),
            "dynamic JSX href"
                if server
                    && file.starts_with("src/")
                    && read(file)?
                        .lines()
                        .nth(line.saturating_sub(1))
                        .is_some_and(|s| {
                            s.trim_start().starts_with("<a href={")
                                && s.contains("rel=\"noreferrer\"")
                        }) => {}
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

pub(super) fn verify(
    g: &Graph,
    used: &BTreeSet<&String>,
    findings: &[Value],
    file: &str,
) -> Result<bool> {
    complete(g, used, file.starts_with("server/"), 0)?;
    if !findings.is_empty() {
        return Err("unexpected findings after declaration edit".into());
    }
    Ok(false)
}

// 単独の型モジュールに限る。ファイル名だけでなく型名の別ファイルでの言及も保護する。
pub(in crate::project) fn type_leaf(
    g: &Graph,
    used: &BTreeSet<&String>,
    target: &str,
) -> Result<()> {
    if g.files.len() != used.len() + 1
        || !profile(&g.files)
        || super::worker::profile(&g.files)
        || super::workflow::profile(&g.files)
        || !source(target)
        || !target.ends_with(".ts")
        || !ordinary_name(target)
        || used.iter().any(|f| f.as_str() == target)
        || g.edges.iter().any(|(a, b, _)| a == target || b == target)
        || g.hints
            .iter()
            .any(|h| h.kind == "module" || h.matches(target))
    {
        return Err("not an isolated type".into());
    }
    layout(&g.files)?;
    complete(g, used, false, 1)?;
    settings(g, false)?;
    config(g, None)?;
    mount(g, target)?;
    let text = read(target)?;
    let format = r"^export type ([A-Za-z_][A-Za-z0-9_]*) = \{(?:\s*[A-Za-z_]\w*:\s*(?:number|boolean|string);?)+\s*\};\s*$";
    let name = capture(&text, format).ok_or("not a standalone type")?;
    let stem = target[4..target.len() - 3].to_ascii_lowercase();
    let indirect = Regex::new(
        r"\b(?:eval|require|createRequire|Function|glob|globSync)\b|import\s*\.\s*meta\s*(?:\[|\.\s*resolve)|\bdeclare\s+module",
    )?;
    for f in &g.files {
        if f == target {
            continue;
        }
        let other = read(f)?;
        if other.to_ascii_lowercase().contains(&stem)
            || other.contains(name)
            || (f.starts_with(".github/") && (other.contains("src/") || other.contains(".ts")))
        {
            return Err("possible path or type consumer".into());
        }
        if !script(f) {
            continue;
        }
        if indirect.is_match(&other) {
            return Err("indirect loader".into());
        }
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &other, SourceType::from_path(f)?).parse();
        let built = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program);
        if !parsed.diagnostics.is_empty()
            || !built.diagnostics.is_empty()
            || built.semantic.nodes().iter().any(|n| match n.kind() {
                AstKind::ImportExpression(i) => !matches!(i.source, Expression::StringLiteral(_)),
                AstKind::ExportAllDeclaration(_) | AstKind::ExportFromDeclaration(_) => true,
                _ => false,
            })
        {
            return Err("unknown type consumer".into());
        }
    }
    Ok(())
}

fn delete_type(g: &Graph, findings: &[Value], item: &Value, apply: bool) -> Result<bool> {
    let target = item["file"].as_str().ok_or("missing file")?;
    if item["confidence"] != "high"
        || !source(target)
        || !target.ends_with(".ts")
        || findings.iter().any(|f| {
            f != item
                && (f["category"] != "types" || f["usedLocally"] != true || f["file"] == target)
        })
    {
        return Err("unverified isolated type".into());
    }
    let mut files = g.files.clone();
    files.remove(target);
    let expected: Vec<_> = findings.iter().filter(|f| *f != item).cloned().collect();
    let before = read(target)?;
    let original = pin(target)?;
    super::super::analyze(
        files.clone(),
        &["--ci".into()],
        Some(Mode::Verify(expected.clone())),
    )?;
    if apply {
        if !clean(&g.files)? {
            return Err("inputs changed".into());
        }
        remove_checked(target, before.as_bytes(), original)?;
        super::super::analyze(files, &["--ci".into()], Some(Mode::Verify(expected)))?;
    }
    println!(
        "{}",
        json!({"applied":apply,"changes":[{"file":target,"action":"delete","reason":item["detail"]}]})
    );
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
    if ignores.is_empty()
        && let Some(item) = findings.iter().find(|i| i["category"] == "files")
    {
        type_leaf(g, used, item["file"].as_str().ok_or("missing candidate")?)?;
        return delete_type(g, findings, item, apply);
    }
    let [item] = findings else {
        return Err("requires exactly one candidate".into());
    };
    let helper = item["category"] == "exports";
    if (!helper && item["category"] != "types")
        || item["usedLocally"] != true
        || !ignores.is_empty()
    {
        return Err("requires a single unignored local declaration".into());
    }
    let target = item["file"].as_str().ok_or("missing file")?;
    let name = item["detail"].as_str().ok_or("missing declaration")?;
    if g.hints.iter().any(|h| h.matches(target))
        || g.files.contains(&format!("{target}x"))
        || !flat_source(target, if helper { "server/" } else { "src/" })
        || !target.ends_with(".ts")
        || !g.files.contains(target)
    {
        return Err("unsupported declaration location".into());
    }
    complete(g, used, helper, 0)?;
    settings(g, helper)?;
    let entry = if helper {
        Some(server::entry(g, target)?)
    } else {
        None
    };
    config(g, entry.as_deref().map(|id| (target, id)))?;
    reachable(g, target)?;
    let unknown = Regex::new(
        r"\b(?:eval|require|createRequire|Function)\b|\bmodule\s*\.\s*exports|import\s*\.\s*meta\s*(?:\[|\.\s*(?:glob|resolve))",
    )?;
    let indirect = Regex::new(r"\bdeclare\s+module|import\.meta\.glob")?;
    for f in &g.files {
        let text = read(f)?;
        if script(f) {
            if helper && unknown.is_match(&text) {
                return Err("unknown server consumer".into());
            }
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
            return Err("possible external consumer".into());
        }
    }
    let before = read(target)?;
    let (after, byte, remove, reason) = if let Some(entry) = entry {
        let (after, start) = server::edit(&before, name, &entry)?;
        (
            after,
            start,
            "export ",
            "private Vite middleware and test import the retained function, helper only called locally",
        )
    } else {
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
        (
            after.to_owned(),
            0,
            "export",
            "private React entry, type-only local references, retained runtime export",
        )
    };
    super::super::analyze(
        g.files.clone(),
        &["--ci".into()],
        Some(Mode::Trial(target.into(), after.clone())),
    )?;
    if apply {
        if !clean(&g.files)? || read(target)? != before {
            return Err("inputs changed".into());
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
        json!({"applied":apply,"changes":[{"file":target,"action":"remove-export","reason":reason,"edits":[{"name":name,"line":item["line"],"byte":byte,"remove":remove}],"localUseLines":item["localUseLines"]}]})
    );
    Ok(false)
}
