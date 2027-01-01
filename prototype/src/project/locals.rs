// 到達したファイルの名前の利用だけを検査する。初期化子や import の削除可否は判定しない。
use super::*;
use oxc_ast::ast::BindingPattern;
use oxc_semantic::{Semantic, SymbolId};
use oxc_syntax::module_record::ModuleRecord;

#[derive(Default)]
pub(super) struct Report(BTreeMap<String, Vec<Value>>);

// 外部からの読み取りが一度でもあれば調査対象から外す。
fn unread(
    sem: &Semantic,
    id: SymbolId,
    node: AstKind,
    kind: &str,
    split: bool,
) -> Option<(usize, usize)> {
    // 書き込みだけの変数と、自分自身からしか呼ばれない関数を区別する。
    let mut writes = 0;
    let mut recursive = 0;
    let nodes = sem.nodes();
    for reference in sem.symbol_references(id) {
        let usage = reference.flags();
        // 型注釈内の typeof は同名の型別名ではなく値を読む。
        if split {
            let query = matches!(
                nodes
                    .ancestor_kinds(reference.node_id())
                    .find(|k| !matches!(k, AstKind::TSQualifiedName(_))),
                Some(AstKind::TSTypeQuery(_))
            );
            if (kind == "type") != (usage.is_type_only() && !query) {
                continue;
            }
        }
        if reference.is_write() {
            writes += 1
        }
        if reference.is_read() || reference.is_type() || usage.is_value_as_type() {
            if matches!(kind, "function" | "type" | "interface")
                && node
                    .span()
                    .contains_inclusive(sem.reference_span(reference))
            {
                recursive += 1;
            } else {
                return None;
            }
        }
    }

    Some((writes, recursive))
}

// 残余に含めたくないキーを抜き出すこと自体に意味がある。
fn excluded_from_rest(pattern: &BindingPattern, span: oxc_span::Span) -> bool {
    if !pattern.span().contains_inclusive(span) {
        return false;
    }
    match pattern {
        BindingPattern::ObjectPattern(o) => o.properties.iter().any(|p| {
            p.value.span().contains_inclusive(span)
                && (o.rest.is_some() || excluded_from_rest(&p.value, span))
        }),
        BindingPattern::ArrayPattern(a) => a
            .elements
            .iter()
            .filter_map(|p| p.as_binding_pattern())
            .any(|p| excluded_from_rest(p, span)),
        BindingPattern::AssignmentPattern(a) => excluded_from_rest(&a.left, span),
        _ => false,
    }
}

impl Report {
    pub(super) fn collect(
        &mut self,
        file: &str,
        source: &str,
        sem: &Semantic,
        record: &ModuleRecord,
    ) {
        if [".d.ts", ".d.mts", ".d.cts"]
            .iter()
            .any(|ext| file.ends_with(ext))
        {
            return;
        }
        let scope = sem.scoping();
        let nodes = sem.nodes();
        let line = css::lines(source, 1);
        let exported: HashSet<_> = record
            .local_export_entries
            .iter()
            .chain(&record.indirect_export_entries)
            .filter_map(|e| scope.get_root_binding(e.local_name.name()?.as_str().into()))
            .collect();
        let jsx = nodes
            .iter()
            .any(|n| matches!(n.kind(), AstKind::JSXElement(_) | AstKind::JSXFragment(_)));
        let imports: BTreeMap<_, _> = record
            .import_entries
            .iter()
            .map(|i| (i.local_name.name.as_str(), i.module_request.name.as_str()))
            .collect();
        let mut counts = BTreeMap::new();
        let mut rows = Vec::new();
        for id in scope.symbol_ids() {
            let flags = scope.symbol_flags(id);
            if exported.contains(&id) || flags.is_ambient() {
                continue;
            }
            // 型別名と変数は同名でも別の空間に属する。他の宣言マージは分解しない。
            let redeclared = scope.symbol_redeclarations(id);
            let split = redeclared.len() == 2
                && redeclared.iter().any(|r| {
                    matches!(
                        nodes.kind(r.declaration),
                        AstKind::TSTypeAliasDeclaration(_)
                    )
                })
                && redeclared
                    .iter()
                    .any(|r| matches!(nodes.kind(r.declaration), AstKind::VariableDeclarator(_)));
            let original = (scope.symbol_declaration(id), scope.symbol_span(id));
            let entries = std::iter::once(original).filter(|_| !split).chain(
                redeclared
                    .iter()
                    .filter(|_| split)
                    .map(|r| (r.declaration, r.span)),
            );
            for (decl, span) in entries {
                if nodes
                    .ancestor_kinds(decl)
                    .any(|a| matches!(a, AstKind::TSModuleBlock(_)))
                {
                    continue;
                }
                let node = nodes.kind(decl);
                let name = scope.symbol_name(id);
                let root = scope.symbol_scope_id(id) == scope.root_scope_id();
                let mut hold = None;
                let mut initialized = false;
                let kind = match node {
                    AstKind::VariableDeclarator(v) => {
                        if let AstKind::VariableDeclaration(d) = nodes.parent_kind(decl)
                            && d.kind.is_using()
                        {
                            continue;
                        }
                        initialized = v.init.is_some();
                        if name.starts_with('_') && v.id.is_destructuring_pattern() {
                            hold = Some("intentional-pattern")
                        } else if excluded_from_rest(&v.id, span) {
                            hold = Some("object-rest")
                        }
                        "variable"
                    }
                    AstKind::Function(f) if f.is_function_declaration() && f.body.is_some() => {
                        "function"
                    }
                    AstKind::Class(c) if c.is_declaration() => {
                        // デコレーターや静的初期化からクラス自体が登録される可能性がある。
                        if !c.decorators.is_empty()
                            || c.body.body.iter().any(|m| {
                                m.has_decorator()
                                    || m.is_static_block()
                                    || (m.r#static() && m.is_property())
                            })
                        {
                            hold = Some("class-initialization");
                        }
                        "class"
                    }
                    AstKind::TSTypeAliasDeclaration(_) => "type",
                    AstKind::TSInterfaceDeclaration(_) => "interface",
                    AstKind::ImportSpecifier(_)
                    | AstKind::ImportDefaultSpecifier(_)
                    | AstKind::ImportNamespaceSpecifier(_) => {
                        if jsx && name == "React" {
                            hold = Some("jsx-runtime")
                        }
                        if flags.is_type_import() {
                            "typeImport"
                        } else {
                            "import"
                        }
                    }
                    AstKind::FormalParameter(p)
                        if p.accessibility.is_none() && !p.readonly && !p.r#override =>
                    {
                        match nodes.ancestor_kinds(decl).nth(1) {
                            Some(AstKind::ArrowFunctionExpression(_)) => {}
                            Some(AstKind::Function(f)) if f.body.is_some() => {}
                            _ => continue,
                        }
                        hold = Some("parameter-contract");
                        "parameter"
                    }
                    _ => continue,
                };
                // 使用状況だけが入れ替わっても、別スコープへ除外を引き継がない。
                let pos = span.start as usize;
                *counts.entry((line(pos), name)).or_insert(0usize) += 1;
                let Some((writes, recursive)) = unread(sem, id, node, kind, split) else {
                    continue;
                };
                if !split && !redeclared.is_empty() {
                    hold = Some("merged-declaration")
                } else if scope
                    .scope_flags(scope.symbol_scope_id(id))
                    .contains_direct_eval()
                {
                    hold = Some("direct-eval")
                } else if root
                    && !record.has_module_syntax
                    && !file.ends_with(".mjs")
                    && !file.ends_with(".mts")
                {
                    hold = Some("script-global")
                }
                let reason = hold.unwrap_or(if recursive > 0 {
                    "self-only"
                } else if writes > 0 {
                    "write-only"
                } else {
                    "no-read"
                });
                let mut row = json!({
                    "file": file, "line": line(pos), "offset": pos, "name": name, "kind": kind,
                    "scope": if root { "top-level" } else { "nested" },
                    "status": if hold.is_some() { "deferred" } else { "candidate" },
                    "reason": reason, "writes": writes, "selfReferences": recursive,
                });
                if kind == "variable" {
                    row["hasInitializer"] = json!(initialized)
                }
                if flags.is_import() || flags.is_type_import() {
                    row["from"] = json!(imports.get(name))
                }
                rows.push(row);
            }
        }
        if !rows.is_empty() {
            for row in &mut rows {
                let name = row["name"].as_str().unwrap();
                if counts[&(row["line"].as_u64().unwrap() as usize, name)] > 1 {
                    row["detail"] = json!(format!("{}@{}", name, row["offset"]));
                }
            }
            self.0.insert(file.into(), rows);
        }
    }
    pub(super) fn findings(&self, used: &BTreeSet<&String>) -> BTreeMap<ci::Finding, &Value> {
        let mut result = BTreeMap::new();
        for (file, rows) in &self.0 {
            if !used.contains(file) {
                continue;
            }
            for row in rows.iter().filter(|r| r["status"] == "candidate") {
                let line = row["line"].as_u64().unwrap();
                let detail = row
                    .get("detail")
                    .unwrap_or(&row["name"])
                    .as_str()
                    .unwrap()
                    .to_owned();
                let category = if row.get("from").is_some() {
                    "localImport"
                } else {
                    "local"
                };
                result.insert(
                    (false, category.into(), file.clone(), line as usize, detail),
                    row,
                );
            }
        }
        result
    }
    pub(super) fn report(&self, used: &BTreeSet<&String>) -> Value {
        json!(
            self.0
                .iter()
                .filter(|(file, _)| used.contains(file))
                .flat_map(|(_, rows)| rows)
                .collect::<Vec<_>>()
        )
    }
}
