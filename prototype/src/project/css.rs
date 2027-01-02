// HTML 入口の到達グラフから定義の候補を抽出する。ファイルの到達判定は変えない。
mod keys;
mod motion;
mod tokens;
use super::*;
use oxc_ast::ast::{AssignmentTarget, ObjectPropertyKind};
use oxc_semantic::Semantic;
use oxc_syntax::operator::{BinaryOperator, LogicalOperator};
use std::sync::LazyLock;

type Name = (&'static str, String);
#[derive(Default)]
pub(super) struct Facts {
    tokens: tokens::Tokens,
    keys: BTreeMap<String, (Vec<String>, usize)>,
    pending: Vec<keys::Pending>,
    definitions: BTreeSet<(Name, usize)>,
    refs: BTreeSet<(Name, usize, &'static str)>,
    unknown: BTreeSet<(&'static str, usize)>,
    links: BTreeSet<String>,
    id_bounds: BTreeSet<(String, String, usize)>,
}

pub(super) fn lines(s: &str, start: usize) -> impl Fn(usize) -> usize {
    let breaks: Vec<_> = s.match_indices('\n').map(|(i, _)| i).collect();
    move |pos| start + breaks.partition_point(|offset| *offset < pos)
}

// 条件の両側を残す。テンプレートの展開数と再帰の深さには上限を置く。
fn values(e: &Expression, depth: u8, sem: Option<&Semantic>) -> Vec<String> {
    let unknown = || vec!["\0".into()];
    if depth == 0 {
        return unknown();
    }
    let next = |x| values(x, depth - 1, sem);
    match e.without_parentheses() {
        // const でも可変オブジェクトや呼び出し結果には展開しない。
        Expression::Identifier(i)
            if let Some(init) = sem.and_then(|s| proof::init(s, i))
                && (matches!(init, Expression::StringLiteral(_))
                    || matches!(init,Expression::ConditionalExpression(c)
                        if matches!(c.consequent,Expression::StringLiteral(_)) && matches!(c.alternate,Expression::StringLiteral(_)))) =>
        {
            next(init)
        }
        Expression::StringLiteral(l) => l
            .value
            .as_str()
            .map(|v| vec![v.into()])
            .unwrap_or_else(unknown),
        Expression::NullLiteral(_) | Expression::BooleanLiteral(_) => vec![String::new()],
        Expression::Identifier(i) if i.name == "undefined" => vec![String::new()],
        Expression::ConditionalExpression(c) => next(&c.consequent)
            .into_iter()
            .chain(next(&c.alternate))
            .collect(),
        Expression::LogicalExpression(l) if l.operator == LogicalOperator::And => next(&l.right),
        Expression::TemplateLiteral(t) => {
            let mut parts = vec![String::new()];
            for (i, q) in t.quasis.iter().enumerate() {
                let Some(text) = q.value.cooked.as_ref().and_then(|v| v.as_str()) else {
                    return unknown();
                };
                for p in &mut parts {
                    p.push_str(text)
                }
                if let Some(expr) = t.expressions.get(i) {
                    let choices = next(expr);
                    if choices.len() * parts.len() > 32 {
                        return unknown();
                    }
                    parts = parts
                        .iter()
                        .flat_map(|p| choices.iter().map(move |v| format!("{p}{v}")))
                        .collect();
                }
            }
            parts
        }
        Expression::CallExpression(c)
            if let Expression::StaticMemberExpression(join) = &c.callee
                && join.property.name == "join"
                && matches!(c.arguments.as_slice(),[Argument::StringLiteral(s)] if s.value.as_str()==Some(" "))
                && let Expression::CallExpression(filter) = &join.object
                && matches!(filter.arguments.as_slice(),[Argument::Identifier(i)] if i.name=="Boolean")
                && let Expression::StaticMemberExpression(method) = &filter.callee
                && method.property.name == "filter"
                && let Expression::ArrayExpression(a) = &method.object =>
        {
            a.elements
                .iter()
                .flat_map(|x| x.as_expression().map(next).unwrap_or_else(unknown))
                .collect()
        }
        _ => unknown(),
    }
}

// 同じモジュールで束縛が確定し、明示したキーだけを受け取る関数に限定する。
// 転送される属性は関数本体の JSX と DOM 操作で引き続き検査する。
pub(super) fn closed_props(parent: AstKind, sem: &oxc_semantic::Semantic, source: &str) -> bool {
    use oxc_ast::ast::{BindingPattern, JSXElementName};
    let AstKind::JSXOpeningElement(tag) = parent else {
        return false;
    };
    let JSXElementName::IdentifierReference(id) = &tag.name else {
        return false;
    };
    let Some(AstKind::Function(f)) = proof::binding(sem, id) else {
        return false;
    };
    let Some(symbol) = f.id.as_ref().and_then(|i| i.symbol_id.get()) else {
        return false;
    };
    let [param] = f.params.items.as_slice() else {
        return false;
    };
    let BindingPattern::ObjectPattern(obj) = &param.pattern else {
        return false;
    };
    let text = f.span.source_text(source);
    !sem.scoping().symbol_is_mutated(symbol)
        && sem.scoping().symbol_redeclarations(symbol).is_empty()
        && f.body.is_some()
        && f.params.rest.is_none()
        && obj.rest.is_none()
        && !text.contains("arguments")
        && !text.contains("eval")
        && !text.contains("\\u")
        && obj.properties.iter().all(|p| {
            p.shorthand
                && p.key.static_name().is_some_and(|k| {
                    !matches!(
                        k.as_str(),
                        None | Some(
                            "class"
                                | "className"
                                | "style"
                                | "id"
                                | "fill"
                                | "stroke"
                                | "dangerouslySetInnerHTML"
                        )
                    )
                })
        })
}

// 既出の通常要素に固定文を表示するだけのスクリプトを構文で確認する。
// 任意の条件式や追加の文、style 要素への書き込みには適用しない。
fn text_only(src: &str, targets: &BTreeSet<&str>) -> bool {
    use oxc_ast::ast::Statement;
    use oxc_syntax::operator::AssignmentOperator;
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, src, SourceType::cjs()).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return false;
    }
    let [stmt] = parsed.program.body.as_slice() else {
        return false;
    };
    let stmt = if let Statement::IfStatement(i) = stmt {
        if i.alternate.is_some()
            || !matches!(&i.test, Expression::BinaryExpression(b)
            if b.operator == BinaryOperator::StrictEquality && matches!(&b.right,Expression::StringLiteral(_))
            && matches!(&b.left,Expression::StaticMemberExpression(m) if m.property.name=="protocol" && matches!(&m.object,Expression::Identifier(id) if id.name=="location")))
        {
            return false;
        }
        &i.consequent
    } else {
        stmt
    };
    let Statement::ExpressionStatement(stmt) = stmt else {
        return false;
    };
    let Expression::AssignmentExpression(a) = &stmt.expression else {
        return false;
    };
    let AssignmentTarget::StaticMemberExpression(m) = &a.left else {
        return false;
    };
    let Expression::CallExpression(c) = &m.object else {
        return false;
    };
    a.operator == AssignmentOperator::Assign
        && matches!(a.right, Expression::StringLiteral(_))
        && m.property.name == "textContent"
        && matches!(&c.callee,Expression::StaticMemberExpression(get) if get.property.name=="getElementById" && matches!(&get.object,Expression::Identifier(id) if id.name=="document"))
        && matches!(c.arguments.as_slice(),[Argument::StringLiteral(id)] if id.value.as_str().is_some_and(|v| targets.contains(v)))
}

// 乗除算や減算は文字列を連結しない。呼び出しや加算の戻り値は推測しない。
fn numeric(e: &Expression, sem: &Semantic, depth: u8) -> bool {
    match e.without_parentheses() {
        Expression::NumericLiteral(_) => true,
        Expression::BinaryExpression(b) => matches!(
            b.operator,
            BinaryOperator::Multiplication
                | BinaryOperator::Division
                | BinaryOperator::Subtraction
                | BinaryOperator::Remainder
        ),
        Expression::Identifier(id) if depth > 0 => {
            proof::init(sem, id).is_some_and(|v| numeric(v, sem, depth - 1))
        }
        _ => false,
    }
}

// 静的な部分も長さ・百分率・算術に限定し、var() が混ざる式は通常の照合へ戻す。
fn dimensions(e: &Expression, sem: &Semantic, depth: u8) -> bool {
    static PART: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A(?:[0-9.,%()+*/\s-]|px|min\(|max\(|calc\(|clamp\()*\z").unwrap()
    });
    let safe = |s: &str| PART.is_match(s);
    match e.without_parentheses() {
        Expression::ConditionalExpression(c) if depth > 0 => {
            dimensions(&c.consequent, sem, depth - 1) && dimensions(&c.alternate, sem, depth - 1)
        }
        Expression::StringLiteral(l) => l.value.as_str().is_some_and(safe),
        Expression::TemplateLiteral(t) => {
            t.expressions.iter().all(|x| numeric(x, sem, 4))
                && t.quasis.iter().all(|q| {
                    q.value
                        .cooked
                        .as_ref()
                        .and_then(|v| v.as_str())
                        .is_some_and(safe)
                })
        }
        _ => false,
    }
}

impl Facts {
    fn reference(&mut self, kind: &'static str, v: &str, n: usize, via: &'static str) {
        for part in v.split_ascii_whitespace() {
            if part.contains('\0') {
                self.unknown.insert((kind, n));
            } else {
                self.refs.insert(((kind, part.into()), n, via));
            }
        }
    }
    fn variables(&mut self, v: &str, n: usize) {
        static VAR: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\bvar\(\s*(--[\w-]+)").unwrap());
        for m in VAR.captures_iter(v) {
            self.reference(
                "property",
                &m[1],
                n + v[..m.get(0).unwrap().start()].matches('\n').count(),
                "var",
            )
        }
    }
    // 実行時に DOM や規則を組み立てる場合は、対応し得る定義だけを保留する。
    pub(super) fn generated(&mut self, n: usize) {
        self.tokens.unknown.insert(n);
        for kind in ["class", "id", "property", "keyframes"] {
            self.unknown.insert((kind, n));
        }
    }

    // 展開先のキーが固定で、DOM の名前やスタイルを渡さないリテラルは除く。
    pub(super) fn spread(&mut self, e: &Expression, sem: &oxc_semantic::Semantic, n: usize) {
        let mut expr = e;
        if let Expression::CallExpression(call) = e
            && let Expression::Identifier(id) = &call.callee
            && let Some(Expression::ArrowFunctionExpression(arrow)) = proof::init(sem, id)
            && let Some(body) = arrow.get_expression()
        {
            expr = body.without_parentheses();
        }
        if let Expression::ObjectExpression(obj) = expr
            && obj.properties.iter().all(|p| {
                let ObjectPropertyKind::ObjectProperty(p) = p else {
                    return false;
                };
                let Some(key) = p.key.static_name() else {
                    return false;
                };
                !matches!(
                    key.as_str(),
                    None | Some(
                        "id" | "class"
                            | "className"
                            | "style"
                            | "fill"
                            | "stroke"
                            | "dangerouslySetInnerHTML"
                    )
                )
            })
        {
            return;
        }
        self.generated(n);
    }

    fn style_value(&mut self, expr: &Expression, n: usize, sem: &Semantic) {
        if dimensions(expr, sem, 8) {
            return;
        }
        for v in values(expr, 8, Some(sem)) {
            self.variables(&v, n);
            if v.contains('\0') {
                self.unknown.insert(("property", n));
            }
        }
    }

    pub(super) fn node(
        &mut self,
        node: AstKind,
        s: &str,
        sem: &Semantic,
        line: impl Fn() -> usize,
    ) {
        if let AstKind::JSXOpeningElement(tag) = node {
            if matches!(&tag.name,oxc_ast::ast::JSXElementName::Identifier(i) if matches!(i.name.as_str(),"style"|"link"|"script"))
            {
                self.tokens.unknown.insert(line());
            }
            return;
        }
        if let AstKind::StaticMemberExpression(m) = node {
            if m.property.name == "className"
                && !matches!(sem.nodes().parent_kind(m.node_id.get()),AstKind::AssignmentExpression(a) if a.left.span()==m.span)
                || m.property.name == "classList"
                    && !matches!(sem.nodes().parent_kind(m.node_id.get()),AstKind::StaticMemberExpression(p) if matches!(p.property.name.as_str(),"add"|"contains"|"remove"|"toggle"|"replace"))
            {
                self.tokens.unknown.insert(line());
            }
            return;
        }
        self.js_style(node, &line);
        match node {
            AstKind::AssignmentExpression(a)
                if let AssignmentTarget::StaticMemberExpression(m) = &a.left =>
            {
                let attr = m.property.name.as_str();
                match attr {
                    "className" | "id" => {
                        for v in values(&a.right, 8, Some(sem)) {
                            self.reference(
                                if attr == "id" { "id" } else { "class" },
                                &v,
                                line(),
                                "DOM",
                            );
                        }
                    }
                    "innerHTML" | "outerHTML" | "cssText" | "adoptedStyleSheets" => {
                        self.generated(line())
                    }
                    _ => {}
                }
            }
            AstKind::JSXAttribute(a) => {
                let attr = a.name.span().source_text(s);
                let kind = match attr {
                    "className" | "class" => "class",
                    "id" => "id",
                    "dangerouslySetInnerHTML" => return self.generated(line()),
                    "fill" | "stroke" | "style" => {
                        if let Some(JSXAttributeValue::StringLiteral(v)) = &a.value
                            && let Some(text) = v.value.as_str()
                        {
                            self.variables(text, line())
                        } else if let Some(JSXAttributeValue::ExpressionContainer(c)) = &a.value
                            && let Some(e) = c.expression.as_expression()
                        {
                            if attr == "style" {
                                self.style_object(e, line(), 8, sem)
                            } else {
                                self.style_value(e, line(), sem)
                            }
                        }
                        return;
                    }
                    _ => return,
                };
                let n = line();
                // コンポーネントやカスタム要素の独自プロパティは対象外。
                if kind == "class"
                    && let AstKind::JSXOpeningElement(tag) =
                        sem.nodes().parent_kind(a.node_id.get())
                    && matches!(&tag.name,oxc_ast::ast::JSXElementName::Identifier(i) if !i.name.contains('-'))
                    && let Some(literal) = match &a.value {
                        Some(JSXAttributeValue::StringLiteral(v)) => Some(v),
                        Some(JSXAttributeValue::ExpressionContainer(c))
                            if let JSXExpression::StringLiteral(v) = &c.expression =>
                        {
                            Some(v)
                        }
                        _ => None,
                    }
                    && let Some(text) = literal.value.as_str()
                    && !literal.span.source_text(s).contains(['&', '\\'])
                {
                    self.tokens.assign(
                        text,
                        n + s[a.span.start as usize..literal.span.start as usize]
                            .matches('\n')
                            .count(),
                    );
                }
                match &a.value {
                    Some(JSXAttributeValue::StringLiteral(v)) => {
                        self.reference(kind, v.value.as_str().unwrap_or("\0"), n, "JSX")
                    }
                    Some(JSXAttributeValue::ExpressionContainer(c))
                        if let Some(e) = c.expression.as_expression() =>
                    {
                        for v in values(e, 8, Some(sem)) {
                            // ID は単一値。クラスは補間内の空白で別の名前を追加できる。
                            if kind == "id"
                                && v.contains('\0')
                                && !v.contains(char::is_whitespace)
                                && matches!(sem.nodes().parent_kind(a.node_id.get()),AstKind::JSXOpeningElement(tag) if matches!(tag.name,oxc_ast::ast::JSXElementName::Identifier(_)))
                                && let Some((prefix, suffix)) = v.split_once('\0')
                                && !suffix.contains('\0')
                                && (!prefix.is_empty() || !suffix.is_empty())
                            {
                                self.id_bounds.insert((prefix.into(), suffix.into(), n));
                                continue;
                            }
                            self.reference(kind, &v, n, "JSX")
                        }
                    }
                    _ => {
                        self.unknown.insert((kind, n));
                    }
                }
            }
            AstKind::CallExpression(c) if let Expression::StaticMemberExpression(m) = &c.callee => {
                let method = m.property.name.as_str();
                self.tokens.call(c, method, sem, &line);
                match method {
                    "write" | "writeln" if matches!(&m.object,Expression::Identifier(id) if id.name=="document") =>
                    {
                        return self.generated(line());
                    }
                    "insertRule" | "insertAdjacentHTML" | "replaceSync" => {
                        return self.generated(line());
                    }
                    "setAttribute" => {
                        let Some(Argument::StringLiteral(attr)) = c.arguments.first() else {
                            return self.generated(line());
                        };
                        let kind = match attr.value.as_str() {
                            Some("class") => "class",
                            Some("id") => "id",
                            Some("style") => return self.generated(line()),
                            _ => return,
                        };
                        if let Some(Argument::StringLiteral(value)) = c.arguments.get(1) {
                            self.reference(
                                kind,
                                value.value.as_str().unwrap_or("\0"),
                                line(),
                                "setAttribute",
                            );
                        } else {
                            self.unknown.insert((kind, line()));
                        }
                    }
                    "getPropertyValue" => {
                        if let Some(Argument::StringLiteral(v)) = c.arguments.first() {
                            self.reference(
                                "property",
                                v.value.as_str().unwrap_or("\0"),
                                line(),
                                "getPropertyValue",
                            );
                        } else {
                            self.unknown.insert(("property", line()));
                        }
                    }
                    _ => {}
                }
                let Expression::StaticMemberExpression(obj) = &m.object else {
                    return;
                };
                if obj.property.name == "classList"
                    && matches!(method, "toggle" | "add" | "remove" | "contains" | "replace")
                {
                    let n = line();
                    for arg in c
                        .arguments
                        .iter()
                        .take(if matches!(method, "toggle" | "contains") {
                            1
                        } else {
                            usize::MAX
                        })
                    {
                        if let Argument::StringLiteral(v) = arg
                            && let Some(v) = v.value.as_str()
                        {
                            self.reference("class", v, n, "classList")
                        } else {
                            self.unknown.insert(("class", n));
                        }
                    }
                } else if obj.property.name == "style"
                    && method == "setProperty"
                    && let Some(Argument::StringLiteral(v)) = c.arguments.first()
                    && let Some(name) = v.value.as_str()
                    && name.starts_with("--")
                {
                    self.definitions.insert((("property", name.into()), line()));
                }
            }
            _ => {}
        }
    }

    pub(super) fn sheet(&mut self, s: &str, start: usize) {
        // 文字列・コメント・属性セレクターは同じバイト数で伏せて行位置を保つ。
        static MASK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?is)/\*.*?\*/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[[^\]]*\]"#).unwrap()
        });
        static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?is)/\*.*?\*/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|@import\s+(?:url\(\s*)?["']?([^"'\s;)]+)"#).unwrap()
        });
        static SEL: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"([.#])(-?[a-zA-Z_][\w-]*)").unwrap());
        static KEY: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?i)^\s*@keyframes\s+["']?(-?[_a-z][\w-]*)["']?\s*$"#).unwrap()
        });
        static PROP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(--[\w-]+)\s*:").unwrap());
        for c in IMPORT.captures_iter(s) {
            if let Some(v) = c.get(1) {
                self.links.insert(v.as_str().into());
            }
        }
        let clean = MASK.replace_all(s, |c: &regex::Captures| {
            c[0].bytes()
                .map(|b| if b == b'\n' { '\n' } else { ' ' })
                .collect::<String>()
        });
        // 引用符付きのアニメーション名を残し、コメントだけを取り除く。
        let motion = MASK.replace_all(s, |c: &regex::Captures| {
            if c[0].starts_with("/*") {
                " ".repeat(c[0].len())
            } else {
                c[0].to_owned()
            }
        });
        let line = lines(s, start);
        if clean.contains("@tailwind") || clean.contains("@unocss") {
            self.tokens.unknown.insert(start);
        }
        let mut pos = 0;
        for (end, delimiter) in clean.match_indices(['{', '}', ';']) {
            let segment = &clean[pos..end];
            let at = |offset| line(pos + offset);
            if delimiter == "{" {
                if let Some(m) = KEY.captures(&motion[pos..end]) {
                    self.definitions
                        .insert((("keyframes", m[1].into()), at(m.get(1).unwrap().start())));
                }
                if !segment.trim_start().starts_with('@') {
                    self.tokens.selector(
                        &motion[pos..end],
                        at(segment.len() - segment.trim_start().len()),
                    );
                }
                if !segment.trim_start().starts_with('@') && !segment.contains('\\') {
                    for m in SEL.captures_iter(segment) {
                        let kind = if &m[1] == "." { "class" } else { "id" };
                        self.definitions
                            .insert(((kind, m[2].into()), at(m.get(1).unwrap().start())));
                    }
                }
            } else {
                if segment
                    .trim_start()
                    .get(..9)
                    .is_some_and(|p| p.eq_ignore_ascii_case("animation"))
                {
                    self.declaration(
                        &motion[pos..end],
                        at(segment.len() - segment.trim_start().len()),
                    );
                }
                if let Some(m) = PROP.captures(segment) {
                    self.definitions
                        .insert((("property", m[1].into()), at(m.get(1).unwrap().start())));
                }
                if let Some(offset) = segment.find("var(") {
                    self.variables(&segment[offset..], at(offset))
                }
            }
            pos = end + 1;
        }
    }

    pub(super) fn external_style(&mut self, n: usize) {
        self.tokens.unknown.insert(n);
    }
    pub(super) fn html(&mut self, s: &str) {
        static TAG: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?is)<!--.*?-->|<template\b[^>]*>.*?</template\s*>|<textarea\b[^>]*>.*?</textarea\s*>|<(script|style)\b((?:[^"'>]|"[^"]*"|'[^']*')*)>(.*?)</(?:script|style)\s*>|<([a-z][\w:-]*)((?:[^"'>]|"[^"]*"|'[^']*')*)>"#).unwrap()
        });
        static ATTR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"\s+([^\s"'=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#).unwrap()
        });
        let line = lines(s, 1);
        let mut targets = BTreeSet::new();
        let mut ids = BTreeSet::new();
        for tag in TAG.captures_iter(s) {
            let Some(name) = tag.get(1).or_else(|| tag.get(4)) else {
                continue;
            };
            let name_start = name.start();
            let name = name.as_str().to_ascii_lowercase();
            let attrs = tag.get(2).or_else(|| tag.get(5)).unwrap();
            let mut stylesheet = false;
            let mut url = None;
            for a in ATTR.captures_iter(attrs.as_str()) {
                let value = a.iter().skip(2).flatten().next().unwrap();
                let v = value.as_str();
                let n = line(attrs.start() + value.start());
                match a[1].to_ascii_lowercase().as_str() {
                    "class" => {
                        if !name.contains('-') && !v.contains(['&', '{', '%']) {
                            self.tokens.assign(v, n);
                        }
                        self.reference("class", v, n, "HTML")
                    }
                    "id" => {
                        if !ids.insert(v) {
                            targets.remove(v);
                        } else if matches!(name.as_str(), "p" | "span" | "div") {
                            targets.insert(v);
                        }
                        self.reference("id", v, n, "HTML")
                    }
                    "style" => {
                        self.variables(v, n);
                        for decl in v.split(';') {
                            self.declaration(decl, n)
                        }
                    }
                    "fill" | "stroke" => self.variables(v, n),
                    "rel" => {
                        stylesheet = v
                            .split_ascii_whitespace()
                            .any(|x| x.eq_ignore_ascii_case("stylesheet"))
                    }
                    "src" if name == "script" => url = Some(v),
                    "href" if name == "link" => url = Some(v),
                    _ => {}
                }
            }
            if name == "script"
                && url.is_none()
                && tag.get(3).is_some_and(|v| {
                    !v.as_str().trim().is_empty() && !text_only(v.as_str(), &targets)
                })
            {
                self.generated(line(name_start));
            }
            if name == "style"
                && let Some(body) = tag.get(3)
            {
                self.sheet(body.as_str(), line(body.start()))
            }
            if (stylesheet || name == "script")
                && let Some(v) = url
            {
                self.links.insert(v.into());
            }
        }
    }
}

pub(super) fn report(
    g: &Graph,
    facts: &BTreeMap<String, Facts>,
    used: &BTreeSet<&String>,
    verbose: bool,
    report: &mut Value,
    findings: &mut BTreeSet<ci::Finding>,
) {
    // 文書・テスト・設定からの参照を画面の利用根拠にしない。
    let mut pending: Vec<_> = g
        .roots
        .iter()
        .filter(|(_, r)| *r == "HTML entry")
        .map(|(f, _)| f.clone())
        .collect();
    let mut seen = BTreeSet::new();
    let mut skipped = BTreeSet::new();
    let pkg = &g.manifests["package.json"];
    if pkg["private"] == false || pkg.get("exports").is_some() {
        skipped.insert("package.json".to_owned());
    }
    let mut defs = vec![];
    let mut bounds = vec![];
    let mut refs = BTreeMap::<_, Vec<_>>::new();
    let mut dynamic = BTreeMap::<_, Vec<_>>::new();
    let mut outgoing = BTreeMap::<_, Vec<_>>::new();
    for (from, to, why) in &g.edges {
        if (why.starts_with("module ")
            && !why.ends_with("(types)")
            && !why.contains("?raw")
            && !why.contains("?url")
            && !why.contains("?inline"))
            || matches!(why.as_str(), "import()" | "const import()" | "require")
        {
            outgoing.entry(from).or_default().push(to);
        }
    }
    while let Some(file) = pending.pop() {
        if !seen.insert(file.clone()) {
            continue;
        }
        let Some(f) = facts.get(&file) else {
            if script(&file) || file.ends_with(".scss") || file.ends_with(".less") {
                skipped.insert(file);
            }
            continue;
        };
        if file.ends_with(".module.css") {
            skipped.insert(file);
            continue;
        }
        if file.ends_with(".css")
            && g.public
                .as_ref()
                .is_some_and(|p| file.starts_with(&format!("{p}/")))
        {
            skipped.insert(file.clone());
        }
        if let Some(next) = outgoing.get(&file) {
            pending.extend(next.iter().copied().cloned())
        }
        for spec in &f.links {
            if let Some(target) = g.local_target(&file, spec) {
                pending.push(target)
            } else {
                skipped.insert(file.clone());
            }
        }
        if used.contains(&file) {
            for (key, n) in &f.definitions {
                defs.push((key, file.clone(), n))
            }
        }
        let mut unknown = Vec::new();
        f.resolve_keys(&file, facts, &mut refs, &mut unknown);
        if !unknown.is_empty() {
            dynamic.entry("class").or_default().extend(unknown);
        }
        for (key, n, via) in &f.refs {
            refs.entry(key.clone())
                .or_default()
                .push(json!({"file":file,"line":n,"via":via}));
        }
        for (prefix, suffix, n) in &f.id_bounds {
            bounds.push((prefix, suffix, json!({"file":file,"line":n})));
        }
        for (kind, n) in &f.unknown {
            dynamic
                .entry(*kind)
                .or_default()
                .push(json!({"file":file,"line":n}));
        }
    }
    defs.sort();
    let mut rows = vec![];
    let mut deferred = vec![];
    for (key, file, n) in defs {
        let mut row = json!({"file":file,"line":n,"kind":key.0,"name":key.1});
        if let Some(sources) = refs.get(key) {
            if verbose {
                row["status"] = json!("referenced");
                row["sources"] = json!(sources);
                rows.push(row);
            }
            continue;
        }
        let mut possible = dynamic.get(key.0).cloned().unwrap_or_default();
        if key.0 == "id" {
            for (prefix, suffix, source) in &bounds {
                if key
                    .1
                    .strip_prefix(prefix.as_str())
                    .is_some_and(|tail| tail.ends_with(suffix.as_str()))
                {
                    possible.push(source.clone());
                }
            }
        }
        if !possible.is_empty() || !skipped.is_empty() {
            row["status"] = json!("unknown");
            if !possible.is_empty() {
                row["sources"] = Value::Array(possible);
            }
            if !skipped.is_empty() {
                row["incomplete"] = json!(skipped);
            }
            deferred.push(row.clone());
        } else {
            let category = match key.0 {
                "class" => "cssClass",
                "id" => "cssId",
                "property" => "cssProperty",
                "keyframes" => "cssKeyframes",
                _ => unreachable!(),
            };
            row["status"] = json!("candidate");
            findings.insert((false, category.into(), file, *n, key.1.clone()));
        }
        if verbose {
            rows.push(row);
        }
    }
    let tokens = tokens::check(g, facts, used, &seen, &skipped, &mut deferred, findings);
    if verbose {
        report["css"] = json!({"definitions":rows,"incomplete":skipped,"classTokens":tokens});
    }
    if !deferred.is_empty() {
        report["cssDeferred"] = json!(deferred);
    }
}
