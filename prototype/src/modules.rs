// Retain small, owned facts only. Oxc's program and arena are dropped after each file.
use oxc_ast::{AstKind, ast::*};
use oxc_semantic::{Semantic, SymbolId};
use oxc_span::GetSpan;
use oxc_syntax::module_record::{
    ExportExportName, ExportImportName, ExportLocalName, ImportImportName, ModuleRecord,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap as Map, BTreeSet as Set};

#[derive(Default)]
pub struct Facts {
    pub(crate) exports: Map<String, (bool, u32)>,
    members: Vec<(String, String, &'static str)>,
    pub references: Set<(String, String)>,
    accesses: Set<(String, String, String)>,
    pub(crate) opaque: Set<String>,
    pub(crate) forwards: Map<String, (String, String)>,
    pub(crate) stars: Set<String>,
    runtime: Set<String>,
    duplicates: Set<String>,
    pub binaries: Set<String>,
}

fn access(sem: &Semantic, symbol: SymbolId, record: &ModuleRecord) -> Set<String> {
    let mut fields = Set::new();
    let mut pending = vec![symbol];
    let mut seen = Set::new();
    while let Some(symbol) = pending.pop() {
        if !seen.insert(symbol) {
            continue;
        }
        for r in sem.symbol_references(symbol) {
            let span = sem.reference_span(r);
            let field = match sem.nodes().parent_kind(r.node_id()) {
                // Destructuring reads source keys, regardless of local names or defaults.
                AstKind::VariableDeclarator(v)
                    if v.init.as_ref().is_some_and(|init| init.span() == span)
                        && let BindingPattern::ObjectPattern(pattern) = &v.id =>
                {
                    if pattern.rest.is_some() {
                        fields.insert("*".to_string());
                    }
                    for prop in &pattern.properties {
                        fields.insert(
                            prop.key
                                .static_name()
                                .and_then(|s| s.as_str().map(str::to_owned))
                                .unwrap_or_else(|| "*".into()),
                        );
                    }
                    continue;
                }
                AstKind::AssignmentExpression(a)
                    if a.right.span() == span
                        && let AssignmentTarget::ObjectAssignmentTarget(pattern) = &a.left
                        && matches!(
                            sem.nodes()
                                .ancestor_kinds(a.node_id.get())
                                .find(|k| !matches!(k, AstKind::ParenthesizedExpression(_))),
                            Some(AstKind::ExpressionStatement(_))
                        ) =>
                {
                    if pattern.rest.is_some() {
                        fields.insert("*".to_string());
                    }
                    for prop in &pattern.properties {
                        fields.insert(match prop {
                            AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
                                p.binding.name.to_string()
                            }
                            AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => p
                                .name
                                .static_name()
                                .and_then(|s| s.as_str().map(str::to_owned))
                                .unwrap_or_else(|| "*".into()),
                        });
                    }
                    continue;
                }
                AstKind::VariableDeclarator(v)
                    if v.init.as_ref().is_some_and(|init| init.span() == span)
                        && let BindingPattern::BindingIdentifier(id) = &v.id
                        && let Some(alias) = id.symbol_id.get()
                        && let AstKind::VariableDeclaration(decl) =
                            sem.nodes().parent_kind(v.node_id.get())
                        && decl.kind.is_const()
                        && !record.local_export_entries.iter().any(|entry| {
                            entry.local_name.name().and_then(|name| {
                                sem.scoping().get_root_binding(name.as_str().into())
                            }) == Some(alias)
                        }) =>
                {
                    pending.push(alias);
                    continue;
                }
                AstKind::StaticMemberExpression(m) if m.object.span() == span => {
                    m.property.name.to_string()
                }
                AstKind::ComputedMemberExpression(m) if m.object.span() == span => m
                    .static_property_name()
                    .and_then(|s| s.as_str())
                    .unwrap_or("*")
                    .into(),
                AstKind::TSQualifiedName(q) if q.left.span() == span => q.right.name.to_string(),
                AstKind::CallExpression(c) if c.arguments.iter().any(|a| a.span() == span) => {
                    "".into()
                }
                _ => "*".into(),
            };
            fields.insert(field);
        }
    }
    fields
}

impl Facts {
    pub fn collect(
        file: &str,
        record: &ModuleRecord,
        sem: &Semantic,
        targets: &Map<String, String>,
    ) -> Self {
        let mut facts = Self::default();
        // A type-only import still reaches a file but cannot make a runtime cycle.
        let mut typed = Set::new();
        let mut values = Set::new();
        for (position, is_type) in record
            .import_entries
            .iter()
            .map(|e| (e.statement_span.start, e.is_type))
            .chain(
                record
                    .indirect_export_entries
                    .iter()
                    .map(|e| (e.statement_span.start, e.is_type)),
            )
        {
            if is_type {
                typed.insert(position);
            } else {
                values.insert(position);
            }
        }
        for (spec, requests) in &record.requested_modules {
            if let Some(dest) = targets.get(spec.as_str())
                && requests.iter().any(|req| {
                    !req.is_type
                        && (!typed.contains(&req.statement_span.start)
                            || values.contains(&req.statement_span.start))
                })
            {
                facts.runtime.insert(dest.clone());
            }
        }
        let scope = sem.scoping();
        for entry in &record.import_entries {
            let Some(dest) = targets.get(entry.module_request.name.as_str()) else {
                continue;
            };
            let Some(symbol) = scope.get_root_binding(entry.local_name.name.as_str().into()) else {
                continue;
            };
            let name = match &entry.import_name {
                ImportImportName::Name(n) => n.name.to_string(),
                ImportImportName::Default(_) => "default".into(),
                ImportImportName::NamespaceObject => {
                    for field in access(sem, symbol, record) {
                        if field.is_empty() {
                            facts.opaque.insert(dest.clone());
                        } else {
                            facts.references.insert((dest.clone(), field));
                        }
                    }
                    continue;
                }
                _ => continue,
            };
            facts.references.insert((dest.clone(), name.clone()));
            for field in access(sem, symbol, record) {
                facts.accesses.insert((
                    dest.clone(),
                    name.clone(),
                    if field.is_empty() { "*".into() } else { field },
                ));
            }
        }
        for e in record
            .local_export_entries
            .iter()
            .chain(&record.indirect_export_entries)
        {
            let name = match &e.export_name {
                ExportExportName::Name(n) => n.name.to_string(),
                ExportExportName::Default(_) => "default".into(),
                _ => continue,
            };
            let mut ty = e.is_type;
            if let Some(local) = e.local_name.name()
                && let Some(symbol) = scope.get_root_binding(local.as_str().into())
            {
                ty |= scope.symbol_flags(symbol).is_type();
                if matches!(e.local_name, ExportLocalName::Default(_))
                    && record.local_export_entries.iter().any(|x| {
                        matches!(&x.export_name,ExportExportName::Name(n) if n.name==local)
                            && x.local_name.name() == Some(local)
                    })
                {
                    facts.duplicates.insert(local.to_string());
                }
                let mut members = vec![];
                match sem.symbol_declaration(symbol).kind() {
                    AstKind::TSEnumDeclaration(en) => {
                        for member in &en.body.members {
                            if let Some(n) = member.id.static_name().as_str() {
                                members.push((n.to_string(), "enumMembers"))
                            }
                        }
                    }
                    AstKind::TSNamespaceDeclaration(ns) => {
                        if let TSNamespaceDeclarationBody::TSModuleBlock(block) = &ns.body {
                            for stmt in &block.body {
                                if let Statement::ExportDeclaration(ex) = stmt
                                    && let Some(id) = ex.declaration.id()
                                {
                                    members.push((id.name.to_string(), "namespaceMembers"));
                                }
                            }
                        }
                    }
                    _ => {}
                }
                if !members.is_empty() {
                    for field in access(sem, symbol, record) {
                        facts.accesses.insert((
                            file.into(),
                            name.clone(),
                            if field.is_empty() { "*".into() } else { field },
                        ));
                    }
                    facts.members.extend(
                        members
                            .into_iter()
                            .map(|(member, kind)| (name.clone(), member, kind)),
                    );
                }
            }
            if let Some(request) = &e.module_request
                && let Some(dest) = targets.get(request.name.as_str())
                && let ExportImportName::Name(original) = &e.import_name
            {
                facts
                    .forwards
                    .insert(name.clone(), (dest.clone(), original.name.to_string()));
            }
            facts.exports.insert(name, (ty, e.span.start));
        }
        for e in &record.star_export_entries {
            if let Some(request) = &e.module_request
                && let Some(dest) = targets.get(request.name.as_str())
            {
                facts.stars.insert(dest.clone());
            }
        }
        facts
    }
}

pub fn report(
    modules: &Map<String, Facts>,
    used: &Set<&String>,
    roots: &Map<String, String>,
    edges: &Set<(String, String, String)>,
) -> Value {
    let mut refs = Set::new();
    let mut members = Set::new();
    let mut opaque = Set::new();
    let mut graph = Map::new();
    let mut issues = Map::<&str, Vec<Value>>::new();
    for (file, m) in modules.iter().filter(|(f, _)| used.contains(f)) {
        graph.insert(file.clone(), m.runtime.clone());
        refs.extend(m.references.iter().cloned());
        members.extend(m.accesses.iter().cloned());
        opaque.extend(m.opaque.iter().cloned());
        if roots.contains_key(file) {
            refs.insert((file.clone(), "*".into()));
        }
        for name in &m.duplicates {
            issues
                .entry("duplicates")
                .or_default()
                .push(json!({"file":file,"names":[name,"default"]}));
        }
        for name in &m.binaries {
            issues
                .entry("binaries")
                .or_default()
                .push(json!({"file":file,"name":name}));
        }
    }
    for (from, to, why) in edges {
        if used.contains(from)
            && (matches!(why.as_str(), "import()" | "const import()" | "require")
                || why.starts_with("generated Worker")
                || why.starts_with("Vite glob"))
        {
            refs.insert((to.clone(), "*".into()));
        }
    }
    let mut pending: Vec<_> = refs.iter().cloned().collect();
    while let Some((file, name)) = pending.pop() {
        let Some(m) = modules.get(&file) else {
            continue;
        };
        let mut add = |item: (String, String)| {
            if refs.insert(item.clone()) {
                pending.push(item)
            }
        };
        if name == "*" {
            for target in m.forwards.values() {
                add(target.clone());
                members.insert((target.0.clone(), target.1.clone(), "*".to_string()));
            }
        } else if let Some(target) = m.forwards.get(&name) {
            add(target.clone())
        }
        if name != "default" && !m.exports.contains_key(&name) {
            for target in &m.stars {
                add((target.clone(), name.clone()))
            }
        }
    }
    // A named alias can carry static member access through multiple barrels.
    let mut accesses: Vec<_> = members.iter().cloned().collect();
    while let Some((file, name, field)) = accesses.pop() {
        let Some(m) = modules.get(&file) else {
            continue;
        };
        let mut propagate = |target: &String, owner: &String| {
            let item = (target.clone(), owner.clone(), field.clone());
            if members.insert(item.clone()) {
                accesses.push(item)
            }
        };
        if let Some((target, original)) = m.forwards.get(&name) {
            propagate(target, original)
        } else if name != "default" && !m.exports.contains_key(&name) {
            for target in &m.stars {
                propagate(target, &name)
            }
        }
    }
    for (file, m) in modules.iter().filter(|(f, _)| used.contains(f)) {
        if refs.contains(&(file.clone(), "*".into())) {
            continue;
        }
        for (name, (ty, start)) in &m.exports {
            if refs.contains(&(file.clone(), name.clone())) {
                continue;
            }
            let category = match (opaque.contains(file), ty) {
                (true, true) => "nsTypes",
                (true, false) => "nsExports",
                (false, true) => "types",
                (false, false) => "exports",
            };
            issues
                .entry(category)
                .or_default()
                .push(json!({"file":file,"name":name,"byte":start}));
        }
        for (owner, name, kind) in &m.members {
            if !refs.contains(&(file.clone(), owner.clone()))
                || [name.as_str(), "*"].iter().any(|field| {
                    members.contains(&(file.clone(), owner.clone(), field.to_string()))
                })
            {
                continue;
            }
            issues
                .entry(kind)
                .or_default()
                .push(json!({"file":file,"owner":owner,"name":name}));
        }
    }
    json!({"issues":issues,"cycles":cycles(&graph)})
}

// Iterative Kosaraju avoids call-stack growth on long import chains.
fn cycles(graph: &Map<String, Set<String>>) -> Vec<Vec<String>> {
    let mut reverse = Map::<&str, Vec<&str>>::new();
    let mut seen = Set::new();
    let mut order = vec![];
    for (from, targets) in graph {
        for to in targets {
            reverse.entry(to).or_default().push(from);
        }
        let mut stack = vec![(from.as_str(), false)];
        while let Some((node, done)) = stack.pop() {
            if done {
                order.push(node);
                continue;
            }
            if !seen.insert(node) {
                continue;
            }
            stack.push((node, true));
            if let Some(next) = graph.get(node) {
                stack.extend(next.iter().map(|n| (n.as_str(), false)));
            }
        }
    }
    seen.clear();
    let mut groups = vec![];
    for start in order.into_iter().rev() {
        let mut stack = vec![start];
        let mut group = vec![];
        while let Some(node) = stack.pop() {
            if seen.insert(node) {
                group.push(node.to_owned());
                if let Some(next) = reverse.get(node) {
                    stack.extend(next);
                }
            }
        }
        if group.len() > 1 {
            group.sort();
            groups.push(group);
        }
    }
    groups.sort();
    groups
}

fn declaration<'a>(sem: &Semantic<'a>, expr: &Expression) -> Option<AstKind<'a>> {
    let Expression::Identifier(id) = expr else {
        return None;
    };
    let symbol = sem
        .scoping()
        .get_reference(id.reference_id.get()?)
        .symbol_id()?;
    Some(sem.symbol_declaration(symbol).kind())
}
pub fn imported(sem: &Semantic, expr: &Expression, module: &str, name: &str) -> bool {
    let Some(AstKind::ImportSpecifier(binding)) = declaration(sem, expr) else {
        return false;
    };
    matches!(sem.nodes().parent_kind(binding.node_id.get()),AstKind::ImportDeclaration(d) if d.source.value==module&&binding.imported.name()==name)
}

pub fn created_require(sem: &Semantic, expr: &Expression) -> bool {
    let call = match expr {
        Expression::CallExpression(c) => c,
        Expression::Identifier(_) => {
            let Some(AstKind::VariableDeclarator(var)) = declaration(sem, expr) else {
                return false;
            };
            if !matches!(sem.nodes().parent_kind(var.node_id.get()),AstKind::VariableDeclaration(d) if d.kind.is_const())
            {
                return false;
            }
            let Some(Expression::CallExpression(c)) = &var.init else {
                return false;
            };
            c
        }
        _ => return false,
    };
    imported(sem, &call.callee, "node:module", "createRequire")
}

pub(crate) fn field<'a>(expr: &'a Expression<'a>, key: &str) -> Option<&'a Expression<'a>> {
    let Expression::ObjectExpression(object) = expr else {
        return None;
    };
    let mut found = None;
    for item in &object.properties {
        let ObjectPropertyKind::ObjectProperty(prop) = item else {
            return None;
        };
        prop.key.static_name()?;
        if prop.key.is_specific_static_name(key) {
            if found.is_some() {
                return None;
            }
            found = Some(&prop.value);
        }
    }
    found
}

// Follow only the module that supplied this worker's bundle. A className string
// in a different object must not consume a similarly named export.
fn worker_entry(sem: &Semantic, worker: &Expression, source: &str) -> Option<String> {
    let Expression::ArrayExpression(list) = field(worker, "modules")? else {
        return None;
    };
    let [module] = list.elements.as_slice() else {
        return None;
    };
    let Expression::StaticMemberExpression(code) = field(module.as_expression()?, "contents")?
    else {
        return None;
    };
    let Expression::ComputedMemberExpression(index) = &code.object else {
        return None;
    };
    let Expression::StaticMemberExpression(output) = &index.object else {
        return None;
    };
    if code.property.name != "code"
        || index.expression.span().source_text(source) != "0"
        || output.property.name != "output"
    {
        return None;
    }
    let AstKind::VariableDeclarator(var) = declaration(sem, &output.object)? else {
        return None;
    };
    if !matches!(sem.nodes().parent_kind(var.node_id.get()),AstKind::VariableDeclaration(d) if d.kind.is_const())
    {
        return None;
    }
    let Expression::AwaitExpression(wait) = var.init.as_ref()? else {
        return None;
    };
    let Expression::CallExpression(build) = &wait.argument else {
        return None;
    };
    if !imported(sem, &build.callee, "vite", "build") {
        return None;
    }
    let ssr = field(
        field(build.arguments.first()?.as_expression()?, "build")?,
        "ssr",
    )?;
    let Expression::CallExpression(convert) = ssr else {
        return None;
    };
    if !imported(sem, &convert.callee, "node:url", "fileURLToPath") {
        return None;
    }
    let Argument::NewExpression(url) = convert.arguments.first()? else {
        return None;
    };
    if !matches!(&url.callee,Expression::Identifier(id) if id.name=="URL"&&sem.is_reference_to_global_variable(id))
        || url.arguments.get(1)?.span().source_text(source) != "import.meta.url"
    {
        return None;
    }
    let Argument::StringLiteral(path) = url.arguments.first()? else {
        return None;
    };
    Some(path.value.as_str()?.into())
}
pub fn worker_bindings(
    sem: &Semantic,
    node: &NewExpression,
    source: &str,
) -> Vec<(String, String)> {
    let mut result = vec![];
    let mut options = node.arguments.first().and_then(Argument::as_expression);
    if let Some(Expression::CallExpression(convert)) = options
        && convert.callee.span().source_text(source) == "convertV4MiniflareOptions"
    {
        options = convert.arguments.first().and_then(Argument::as_expression);
    }
    let Some(Expression::ArrayExpression(workers)) = options.and_then(|o| field(o, "workers"))
    else {
        return result;
    };
    for worker in workers
        .elements
        .iter()
        .filter_map(ArrayExpressionElement::as_expression)
    {
        let Some(entry) = worker_entry(sem, worker, source) else {
            continue;
        };
        let Some(Expression::ObjectExpression(bindings)) = field(worker, "durableObjects") else {
            continue;
        };
        for binding in &bindings.properties {
            if let ObjectPropertyKind::ObjectProperty(p) = binding
                && field(&p.value, "scriptName").is_none()
                && let Some(Expression::StringLiteral(l)) = field(&p.value, "className")
                && let Some(class) = l.value.as_str()
            {
                result.push((entry.clone(), class.into()));
            }
        }
    }
    result
}
