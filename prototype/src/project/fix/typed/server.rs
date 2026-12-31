// Vite の開発用ミドルウェアから名前付きで読み込むモジュールに限る。
use super::*;
use oxc_ast::ast::{Declaration, ObjectPropertyKind, Program};
use oxc_semantic::Semantic;

fn single_use(sem: &Semantic, name: &str) -> Result<oxc_span::Span> {
    let id = sem
        .scoping()
        .get_root_binding(name.into())
        .ok_or("missing server binding")?;
    let mut refs = sem.symbol_references(id);
    let first = refs.next().ok_or("unused server binding")?;
    if refs.next().is_some() || first.is_type() {
        return Err("ambiguous server binding".into());
    }
    Ok(sem.reference_span(first))
}

// 構成中の import → ハンドラー → 両サーバーの登録 → plugins 配列を照合する。
pub(super) fn middleware(
    program: &Program,
    sem: &Semantic,
    text: &str,
    target: &str,
    entry: &str,
) -> Result<String> {
    let mut handler = None;
    let mut plugin = None;
    let mut imported = false;
    for stmt in &program.body {
        let raw = stmt.span().source_text(text);
        match stmt {
            Statement::ImportDeclaration(d) if d.source.value == format!("./{target}").as_str() => {
                imported = raw.starts_with(&format!("import {{ {entry} }} from "));
            }
            Statement::VariableDeclaration(decl) => {
                let [var] = decl.declarations.as_slice() else {
                    return Err("multiple config bindings".into());
                };
                match &var.init {
                    Some(Expression::ArrayExpression(a)) if a.elements.is_empty() => (),
                    Some(Expression::ArrowFunctionExpression(_))
                        if decl.kind.is_const() && handler.is_none() =>
                    {
                        if !var.span.contains_inclusive(single_use(sem, entry)?) {
                            return Err("missing handler use".into());
                        }
                        handler = capture(raw, r"^const (\w+)(?:\s*:|\s*=)");
                    }
                    Some(Expression::ObjectExpression(o))
                        if decl.kind.is_const() && plugin.is_none() =>
                    {
                        let callback = handler.ok_or("missing middleware")?;
                        if o.properties.len() != 3
                            || !keys(o, &["name", "configureServer", "configurePreviewServer"])
                        {
                            return Err("unsupported server hooks".into());
                        }
                        for prop in &o.properties {
                            match prop {
                                ObjectPropertyKind::ObjectProperty(p)
                                    if p.key.is_specific_static_name("name")
                                        && matches!(p.value, Expression::StringLiteral(_)) => {}
                                ObjectPropertyKind::MethodProperty(m) => {
                                    let code = m
                                        .span
                                        .source_text(text)
                                        .split_whitespace()
                                        .collect::<String>();
                                    let hook = m.key.span().source_text(text);
                                    if code
                                        != format!(
                                            "{hook}(server){{server.middlewares.use({callback});}}"
                                        )
                                    {
                                        return Err("unsupported middleware registration".into());
                                    }
                                }
                                _ => return Err("dynamic server hook".into()),
                            }
                        }
                        plugin = capture(raw, r"^const (\w+)(?:\s*:|\s*=)");
                    }
                    _ => return Err("unknown config binding".into()),
                }
            }
            Statement::FunctionDeclaration(f) if f.body.is_some() && !f.generator => (),
            Statement::ImportDeclaration(_) | Statement::ExportDefaultDeclaration(_) => (),
            _ => return Err("unknown server config statement".into()),
        }
    }
    let callback = handler.ok_or("missing handler")?;
    if callback == "server"
        || sem
            .symbol_references(
                sem.scoping()
                    .get_root_binding(callback.into())
                    .ok_or("missing callback")?,
            )
            .count()
            != 2
    {
        return Err("ambiguous callback".into());
    }
    let id = plugin.ok_or("missing middleware plugin")?;
    if !imported
        || !matches!(program.body.last(),Some(Statement::ExportDefaultDeclaration(d)) if d.span.contains_inclusive(single_use(sem,id)?))
    {
        return Err("unverified server import or plugin".into());
    }
    Ok(id.into())
}

pub(super) fn entry(g: &Graph, path: &str) -> Result<String> {
    let stem = path.strip_suffix(".ts").ok_or("not TypeScript")?;
    let test = format!("{stem}.test.ts");
    let config = "vite.config.ts";
    let config_spec = format!("./{path}");
    let test_spec = format!("./{}", stem.trim_start_matches("server/"));
    let incoming = g
        .edges
        .iter()
        .filter(|(_, to, _)| to == path)
        .map(|(from, _, kind)| (from.as_str(), kind.clone()))
        .collect::<BTreeSet<_>>();
    if !g.roots.contains_key(config)
        || !g.roots.contains_key(&test)
        || incoming
            != BTreeSet::from([
                (config, format!("module {config_spec} (import)")),
                (test.as_str(), format!("module {test_spec} (import)")),
            ])
    {
        return Err("unverified server consumers".into());
    }
    let mut entry = String::new();
    for (file, spec) in [(config, config_spec), (test.as_str(), test_spec)] {
        let source = read(file)?;
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &source, SourceType::ts()).parse();
        let mut found = false;
        for stmt in &parsed.program.body {
            if let Statement::ImportDeclaration(d) = stmt
                && d.source.value == spec.as_str()
            {
                let id = capture(
                    stmt.span().source_text(&source),
                    r"^import \{ (\w+) \} from ",
                )
                .ok_or("unsupported server import")?;
                if found || (!entry.is_empty() && entry != id) {
                    return Err("extra server import".into());
                }
                entry = id.into();
                found = true;
            }
        }
        if file == test {
            let built = SemanticBuilder::new()
                .with_build_nodes(true)
                .build(&parsed.program);
            let sem = &built.semantic;
            let binding = sem
                .scoping()
                .get_root_binding(entry.as_str().into())
                .ok_or("untested export")?;
            if !sem.symbol_references(binding).any(|r| {
                let AstKind::CallExpression(call) = sem.nodes().parent_kind(r.node_id()) else {
                    return false;
                };
                call.callee.span() == sem.reference_span(r)
            }) {
                return Err("missing test call".into());
            }
        }
        if !found {
            return Err("missing named import".into());
        }
    }
    Ok(entry)
}

// 同じ名前の別スコープ・オーバーロード・値の受け渡しは対象外。直接呼び出しの位置も比較する。
fn calls(text: &str, name: &str, entry: &str, exported: bool) -> Result<(usize, Vec<usize>)> {
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, text, SourceType::ts()).parse();
    let built = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&parsed.program);
    let sem = &built.semantic;
    if !parsed.diagnostics.is_empty()
        || !built.diagnostics.is_empty()
        || text.contains('@')
        || text.contains("generated")
        || text.contains("declare ")
    {
        return Err("unsupported server source".into());
    }
    let mut body = None;
    let mut offset = None;
    for stmt in &parsed.program.body {
        let func = match stmt {
            Statement::ExportDeclaration(d) => {
                let Declaration::FunctionDeclaration(f) = &d.declaration else {
                    return Err("unexpected server export".into());
                };
                if f.id.as_ref().is_some_and(|id| id.name == entry) && body.is_none() {
                    body = f.body.as_ref().map(|b| b.span);
                    continue;
                }
                if !exported {
                    return Err("unexpected remaining export".into());
                }
                f
            }
            Statement::FunctionDeclaration(f) if !exported => f,
            Statement::ExportDefaultDeclaration(_) => return Err("default export".into()),
            _ => continue,
        };
        let raw = stmt.span().source_text(text);
        if func.body.is_none()
            || func.generator
            || func.r#async
            || offset.is_some()
            || !raw.starts_with(&format!(
                "{}function {name}(",
                if exported { "export " } else { "" }
            ))
        {
            return Err("ambiguous function".into());
        }
        offset = Some(stmt.span().start as usize);
    }
    let scope = body.ok_or("no retained entry")?;
    let start = offset.ok_or("missing helper")?;
    let id = sem
        .scoping()
        .get_root_binding(name.into())
        .ok_or("unknown function")?;
    let mut refs = vec![];
    for r in sem.symbol_references(id) {
        let span = sem.reference_span(r);
        if !scope.contains_inclusive(span)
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
        return Err("ambiguous local calls".into());
    }
    Ok((start, refs))
}

pub(super) fn edit(text: &str, name: &str, entry: &str) -> Result<(String, usize)> {
    let (start, refs) = calls(text, name, entry, true)?;
    let mut after = text.to_owned();
    after.replace_range(start..start + "export ".len(), "");
    let (offset, updated) = calls(&after, name, entry, false)?;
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
