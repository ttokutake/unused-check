// GitHub Actions から起動する非公開 Node ESM の内部関数だけを扱う。
// アプリの生成物を根拠にスクリプトを修正せず、独立した静的 import 経路を確認する。
use super::*;
use oxc_ast::ast::{Declaration, ImportDeclarationSpecifier};

pub(super) fn profile(files: &HashSet<String>) -> bool {
    files.iter().any(|p| p.starts_with(".github/workflows/"))
        && files.iter().any(|p| p.ends_with(".test.mjs"))
}

pub(super) fn inputs(files: &HashSet<String>) -> Result<()> {
    let input = Regex::new(
        r"^(?:(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:mjs|ts|tsx|js|css|html|md|json|jsonc|webmanifest|png|sh|qnt)|\.github/workflows/[\w-]+\.ya?ml)$",
    )?;
    if !files.contains("package.json")
        || !git(&["ls-files", "--others", "-z"])?.is_empty()
        || files.iter().any(|f| {
            !input.is_match(f)
                && !matches!(
                    f.as_str(),
                    ".gitignore"
                        | ".node-version"
                        | "pnpm-lock.yaml"
                        | "pnpm-workspace.yaml"
                        | "LICENSE"
                        | ".unused-check-ignore"
                )
                || (f.ends_with("/package.json") || f.ends_with(".config.mjs"))
        })
    {
        return Err("unsupported workflow input".into());
    }
    Ok(())
}

fn boundary(g: &Graph, used: &BTreeSet<&String>) -> Result<()> {
    let pkg = g.manifests.get("package.json").ok_or("missing package")?;
    if pkg["private"] != true
        || pkg["type"] != "module"
        || !pkg.as_object().is_some_and(|m| {
            m.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "name"
                        | "version"
                        | "type"
                        | "private"
                        | "engines"
                        | "packageManager"
                        | "scripts"
                        | "dependencies"
                        | "devDependencies"
                        | "description"
                        | "license"
                )
            })
        })
        || used.len() != g.files.len()
        || !g.diagnostics.is_empty()
        || !g.ignored.is_empty()
        || !g.directives.is_empty()
        || !g.missing.is_subset(&g.git_ignored)
        || g.git_ignored
            .iter()
            .any(|(from, to)| from.ends_with(".mjs") || to.ends_with(".mjs"))
        || !g.hints.iter().all(|h| h.kind != "module")
        || g.warnings.iter().any(|(_, _, kind)| {
            !matches!(
                kind.as_str(),
                "dynamic URL" | "dynamic readFileSync" | "untracked read target"
            )
        })
    {
        return Err("incomplete private workflow graph".into());
    }
    let command = Regex::new(
        r"^(?:node (?:--test )?[\w/-]+(?:\.[\w-]+)*\.mjs|pnpm [\w:-]+|vite build|tsc (?:--noEmit|-p [\w/-]+)|vitest run [\w/-]+|knip --files|biome ci \.|playwright test|quint run [\w/-]+\.qnt[ \w-]*)$",
    )?;
    if let Some(scripts) = pkg.get("scripts") {
        for value in scripts.as_object().ok_or("invalid scripts")?.values() {
            if !value
                .as_str()
                .is_some_and(|s| s.split(" && ").all(|cmd| command.is_match(cmd)))
            {
                return Err("unsupported workflow scripts".into());
            }
        }
    }
    // Vite の任意プラグインや別の公開ルートにスクリプトが渡る場合を除く。
    let vite = Regex::new(
        r#"(?x)\A\s*import\s+react\s+from\s+"@vitejs/plugin-react";\s*import\s+\{\s*defineConfig\s*\}\s+from\s+"vite";\s*export\s+default\s+defineConfig\(\{\s*plugins:\s*\[react\(\)\],\s*(?://[^\n]*\n\s*)?build:\s*\{\s*(?:(?:modulePreload|manifest|cssCodeSplit):\s*(?:true|false)\s*,?\s*)+\},\s*\}\);\s*\z"#,
    )?;
    for file in &g.files {
        if is_vite(file)
            && (file != "vite.config.ts"
                || !(ci::vite::react_config(file) || vite.is_match(&read(file)?)))
        {
            return Err("unsupported workflow build config".into());
        }
        if file.ends_with(".sh") || file.starts_with(".github/workflows/") {
            let source = read(file)?;
            if [
                "import(",
                "--loader",
                "--import",
                "--require",
                "node -e ",
                "NODE_OPTIONS",
                "node --eval",
            ]
            .iter()
            .any(|s| source.contains(s))
            {
                return Err("unknown workflow loader".into());
            }
        }
    }
    Ok(())
}

pub(super) fn verify(g: &Graph, used: &BTreeSet<&String>, findings: &[Value]) -> Result<bool> {
    boundary(g, used)?;
    if !findings.is_empty() {
        return Err("unexpected workflow diagnostics".into());
    }
    Ok(false)
}

// テスト用と通常用の起動点を区別する。文書からのリンクだけでは到達扱いにしない。
fn paths(g: &Graph, test: bool) -> Result<BTreeSet<String>> {
    let mut seen = BTreeSet::new();
    for (from, to, kind) in &g.edges {
        if from.starts_with(".github/workflows/")
            && g.roots.contains_key(from)
            && kind.starts_with("workflow run at line ")
            && to.ends_with(".mjs")
            && to.ends_with(".test.mjs") == test
        {
            let workflow = read(from)?;
            let command = Regex::new(&format!(
                r#"(?m)^\s*(?:-\s*)?(?:run:\s*)?node(?: --[a-z-]+(?:="\$[A-Z_]+[\w/-]*")?)* {}\s*$"#,
                regex::escape(to)
            ))?;
            let source = read(to)?;
            let alloc = Allocator::default();
            let parsed = Parser::new(&alloc, &source, SourceType::mjs()).parse();
            let executable=parsed.program.body.iter().any(|s|matches!(s,Statement::IfStatement(branch) if branch.test.span().source_text(&source)=="import.meta.main"));
            if command.is_match(&workflow)
                && (if test {
                    source.contains("node:test")
                } else {
                    executable
                })
            {
                seen.insert(to.clone());
            }
        }
    }
    loop {
        let count = seen.len();
        for (from, to, kind) in &g.edges {
            if seen.contains(from)
                && to.ends_with(".mjs")
                && kind.starts_with("module ./")
                && kind.ends_with(".mjs (import)")
            {
                seen.insert(to.clone());
            }
        }
        if count == seen.len() {
            return Ok(seen);
        }
    }
}

// 取り込み側の指定を Oxc で確認し、名前空間・再公開・動的な取得を拒否する。
fn consumers(g: &Graph, targets: &BTreeSet<String>) -> Result<()> {
    let dynamic = Regex::new(r"import\s*\.\s*meta\s*(?:\[|\.\s*(?:glob|resolve))")?;
    for f in &g.files {
        if !script(f) {
            continue;
        }
        let text = read(f)?;
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &text, SourceType::from_path(f)?).parse();
        let built = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program);
        if !parsed.diagnostics.is_empty()
            || !built.diagnostics.is_empty()
            || dynamic.is_match(&text)
            || built.semantic.nodes().iter().any(|n| {
                let sem = &built.semantic;
                match n.kind() {
                    AstKind::ImportExpression(_) | AstKind::ImportNamespaceSpecifier(_) => true,
                    AstKind::IdentifierReference(id)
                        if matches!(id.name.as_str(), "require" | "eval" | "Function") =>
                    {
                        true
                    }
                    AstKind::ImportSpecifier(i) if i.imported.name() == "createRequire" => {
                        i.local.name != "createRequire"
                    }
                    AstKind::IdentifierReference(id) if id.name == "createRequire" => {
                        // 外部ツールの固定パスを解決するだけの呼び出しはモジュールを読み込まない。
                        let mut parents = sem.nodes().ancestor_kinds(n.id());
                        let (
                            Some(AstKind::CallExpression(c)),
                            Some(AstKind::StaticMemberExpression(m)),
                            Some(AstKind::CallExpression(resolve)),
                        ) = (parents.next(), parents.next(), parents.next())
                        else {
                            return true;
                        };
                        if !crate::modules::imported(sem, &c.callee, "node:module", "createRequire")
                            || m.property.name != "resolve"
                            || resolve.callee.span() != m.span
                            || resolve.arguments.len() != 1
                        {
                            return true;
                        }
                        let Some(Expression::StringLiteral(lit)) =
                            resolve.arguments[0].as_expression()
                        else {
                            return true;
                        };
                        !lit.value.as_str().is_some_and(|path| {
                            path.starts_with('@')
                                && path.split('/').all(|part| {
                                    !part.is_empty()
                                        && part != ".."
                                        && part != "."
                                        && !part.contains('\\')
                                })
                                && g.manifests["package.json"]["devDependencies"]
                                    .get(path.split('/').take(2).collect::<Vec<_>>().join("/"))
                                    .is_some()
                        })
                    }
                    _ => false,
                }
            })
        {
            return Err("unknown module consumer".into());
        }
        if f.ends_with(".mjs")
            && parsed.program.body.iter().any(|s| {
                matches!(
                    s,
                    Statement::ExportAllDeclaration(_)
                        | Statement::ExportFromDeclaration(_)
                        | Statement::ExportNamedDeclaration(_)
                )
            })
        {
            return Err("indirect workflow export".into());
        }
        for (from, to, kind) in &g.edges {
            if from != f || !targets.contains(to) {
                continue;
            }
            let Some(spec) = kind
                .strip_prefix("module ")
                .and_then(|s| s.strip_suffix(" (import)"))
            else {
                return Err("indirect workflow consumer".into());
            };
            if !from.ends_with(".mjs")
                || !spec.starts_with("./")
                || !spec.ends_with(".mjs")
                || !parsed.program.body.iter().any(|stmt| {
                    let Statement::ImportDeclaration(d) = stmt else {
                        return false;
                    };
                    d.source.value == spec
                        && d.specifiers.as_ref().is_some_and(|items| {
                            !items.is_empty()
                                && items.iter().all(|s| {
                                    matches!(s, ImportDeclarationSpecifier::ImportSpecifier(_))
                                })
                        })
                })
            {
                return Err("not a direct named import".into());
            }
        }
    }
    Ok(())
}

fn calls(text: &str, name: &str, exported: bool) -> Result<(usize, Vec<usize>)> {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::mjs()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    if !parsed.diagnostics.is_empty()
        || !built.diagnostics.is_empty()
        || [
            "generated",
            "import.meta",
            "@public",
            "@api",
            "process.argv",
        ]
        .iter()
        .any(|s| text.contains(s))
    {
        return Err("unsupported workflow source".into());
    }
    let mut start = None;
    let mut scopes = vec![];
    for stmt in &parsed.program.body {
        let (f, public) = match stmt {
            Statement::ExportDeclaration(d) => {
                let Declaration::FunctionDeclaration(f) = &d.declaration else {
                    return Err("unsupported export".into());
                };
                (f, true)
            }
            Statement::FunctionDeclaration(f) => (f, false),
            Statement::ExportDefaultDeclaration(_) => return Err("default export".into()),
            _ => continue,
        };
        if f.id.as_ref().is_some_and(|id| id.name == name) {
            if public != exported
                || start.is_some()
                || f.generator
                || f.r#async
                || !stmt.span().source_text(text).starts_with(&format!(
                    "{}function {name}(",
                    if public { "export " } else { "" }
                ))
            {
                return Err("ambiguous helper".into());
            }
            start = Some(stmt.span().start as usize);
        } else if public && let Some(body) = &f.body {
            scopes.push(body.span)
        }
    }
    let refs = local_calls(sem, text, name, &scopes)?;
    Ok((start.ok_or("no direct function")?, refs))
}

pub(super) fn run(
    g: &Graph,
    used: &BTreeSet<&String>,
    findings: &[Value],
    ignores: &[Value],
    apply: bool,
) -> Result<bool> {
    let head = git(&["rev-parse", "HEAD"])?;
    boundary(g, used)?;
    if !ignores.is_empty() {
        return Err("protected workflow".into());
    }
    if findings.is_empty() {
        println!("{}", json!({"changes":[],"applied":false}));
        return Ok(false);
    }
    let live = paths(g, false)?;
    let tests = paths(g, true)?;
    let mut targets = BTreeSet::new();
    let mut updates = BTreeMap::new();
    let mut changes = vec![];
    for item in findings {
        let file = item["file"].as_str().ok_or("missing file")?;
        let name = item["detail"].as_str().ok_or("missing name")?;
        if item["category"] != "exports"
            || item["usedLocally"] != true
            || !file.ends_with(".mjs")
            || file.ends_with(".test.mjs")
            || !file.contains('/')
            || file.starts_with("public/")
            || file.starts_with("src/")
            || file.starts_with("dist/")
            || file.starts_with("server/")
            || file.ends_with("/index.mjs")
            || file.ends_with(".config.mjs")
            || g.warnings.iter().any(|(f, _, _)| f == file)
            || g.writes
                .keys()
                .any(|(dest, writer, _)| dest == file || writer == file)
            || g.missing.iter().any(|(f, _)| f == file)
            || !live.contains(file)
            || !tests.contains(file)
            || !targets.insert(file.to_string())
            || g.roots.contains_key(file)
            || g.edges
                .iter()
                .any(|(from, to, _)| to == file && !(live.contains(from) || tests.contains(from)))
            || g.hints.iter().any(|h| h.matches(file))
        {
            return Err("requires independent workflow helpers".into());
        }
        let before = read(file)?;
        let (after, start) = edit_helper(&before, |text, public| calls(text, name, public))?;
        updates.insert(file.to_owned(), (before, after));
        changes.push(json!({"action":"remove-export","file":file,"reason":"private workflow and test paths, direct calls inside retained exports","edits":[{"name":name,"line":item["line"],"byte":start,"remove":"export "}],"localUseLines":item["localUseLines"]}));
    }
    consumers(g, &targets)?;
    let edits = updates
        .iter()
        .map(|(f, (_, after))| (f.clone(), after.clone()))
        .collect();
    super::super::analyze(
        g.files.clone(),
        &["--ci".into()],
        Some(Mode::TrialBatch(edits)),
    )?;
    if apply {
        let mut written = BTreeMap::new();
        for (path, (before, after)) in updates {
            if !clean_after(&g.files, &written)? || head != git(&["rev-parse", "HEAD"])? {
                return Err("workflow input changed".into());
            }
            replace(&path, &before, &after)?;
            written.insert(path, after);
        }
        if !clean_after(&g.files, &written)? || head != git(&["rev-parse", "HEAD"])? {
            return Err("unexpected workflow changes".into());
        }
        super::super::analyze(
            g.files.clone(),
            &["--ci".into()],
            Some(Mode::Verify(vec![])),
        )?;
    }
    println!("{}", json!({"applied":apply,"changes":changes}));
    Ok(false)
}
