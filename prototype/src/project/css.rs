// HTML 入口の調査専用。ファイルの到達判定、CI、修正計画には書き戻さない。
mod keys;
mod motion;
use super::*;
use oxc_syntax::operator::LogicalOperator;
use std::sync::LazyLock;

type Name = (&'static str, String);
#[derive(Default)]
pub(super) struct Facts {
    keys: BTreeMap<String, (Vec<String>, usize)>,
    pending: Vec<keys::Pending>,
    definitions: BTreeSet<(Name, usize)>,
    refs: BTreeSet<(Name, usize, &'static str)>,
    unknown: BTreeSet<(&'static str, usize)>,
    links: BTreeSet<String>,
}

pub(super) fn lines(s: &str, start: usize) -> impl Fn(usize) -> usize {
    let breaks: Vec<_> = s.match_indices('\n').map(|(i, _)| i).collect();
    move |pos| start + breaks.partition_point(|offset| *offset < pos)
}

// 条件の両側を残す。テンプレートの展開数と再帰の深さには上限を置く。
fn values(e: &Expression, depth: u8) -> Vec<String> {
    let unknown = || vec!["\0".into()];
    if depth == 0 {
        return unknown();
    }
    let next = |x| values(x, depth - 1);
    match e.without_parentheses() {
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
    pub(super) fn node(&mut self, node: AstKind, s: &str, line: impl Fn() -> usize) {
        self.js_style(node, s, &line);
        match node {
            AstKind::JSXAttribute(a) => {
                let attr = a.name.span().source_text(s);
                let kind = match attr {
                    "className" | "class" => "class",
                    "id" => "id",
                    "fill" | "stroke" | "style" => {
                        if let Some(JSXAttributeValue::StringLiteral(v)) = &a.value
                            && let Some(text) = v.value.as_str()
                        {
                            self.variables(text, line())
                        }
                        return;
                    }
                    _ => return,
                };
                let n = line();
                match &a.value {
                    Some(JSXAttributeValue::StringLiteral(v)) => {
                        self.reference(kind, v.value.as_str().unwrap_or("\0"), n, "JSX")
                    }
                    Some(JSXAttributeValue::ExpressionContainer(c))
                        if let Some(e) = c.expression.as_expression() =>
                    {
                        for v in values(e, 8) {
                            self.reference(kind, &v, n, "JSX")
                        }
                    }
                    _ => {
                        self.unknown.insert((kind, n));
                    }
                }
            }
            AstKind::CallExpression(c)
                if let Expression::StaticMemberExpression(m) = &c.callee
                    && let Expression::StaticMemberExpression(obj) = &m.object =>
            {
                let method = m.property.name.as_str();
                if obj.property.name == "classList"
                    && matches!(method, "toggle" | "add" | "remove" | "contains")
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
        let mut pos = 0;
        for (end, delimiter) in clean.match_indices(['{', '}', ';']) {
            let segment = &clean[pos..end];
            let at = |offset| line(pos + offset);
            if delimiter == "{" {
                if let Some(m) = KEY.captures(&motion[pos..end]) {
                    self.definitions
                        .insert((("keyframes", m[1].into()), at(m.get(1).unwrap().start())));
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

    pub(super) fn html(&mut self, s: &str) {
        static TAG: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?is)<!--.*?-->|<template\b[^>]*>.*?</template\s*>|<textarea\b[^>]*>.*?</textarea\s*>|<(script|style)\b((?:[^"'>]|"[^"]*"|'[^']*')*)>(.*?)</(?:script|style)\s*>|<([a-z][\w:-]*)((?:[^"'>]|"[^"]*"|'[^']*')*)>"#).unwrap()
        });
        static ATTR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"\s+([^\s"'=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#).unwrap()
        });
        let line = lines(s, 1);
        for tag in TAG.captures_iter(s) {
            let Some(name) = tag.get(1).or_else(|| tag.get(4)) else {
                continue;
            };
            let name = name.as_str().to_ascii_lowercase();
            let attrs = tag.get(2).or_else(|| tag.get(5)).unwrap();
            let mut stylesheet = false;
            let mut url = None;
            for a in ATTR.captures_iter(attrs.as_str()) {
                let value = a.iter().skip(2).flatten().next().unwrap();
                let v = value.as_str();
                let n = line(attrs.start() + value.start());
                match a[1].to_ascii_lowercase().as_str() {
                    "class" => self.reference("class", v, n, "HTML"),
                    "id" => self.reference("id", v, n, "HTML"),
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

pub(super) fn report(g: &Graph, facts: &BTreeMap<String, Facts>, filters: &[Regex]) -> Value {
    // 文書・テスト・設定からの参照を画面の利用根拠にしない。
    let mut pending: Vec<_> = g
        .roots
        .iter()
        .filter(|(_, r)| *r == "HTML entry")
        .map(|(f, _)| f.clone())
        .collect();
    let mut seen = BTreeSet::new();
    let mut skipped = BTreeSet::new();
    let mut defs = vec![];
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
        let Some(f) = facts.get(&file) else { continue };
        if file.ends_with(".module.css") {
            skipped.insert(file);
            continue;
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
        if !g.ignored.contains(&file) && !filters.iter().any(|p| p.is_match(&file)) {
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
        for (kind, n) in &f.unknown {
            dynamic
                .entry(*kind)
                .or_default()
                .push(json!({"file":file,"line":n}));
        }
    }
    defs.sort();
    let mut rows = vec![];
    for (key, file, n) in defs {
        let mut row = json!({"file":file,"line":n,"kind":key.0,"name":key.1});
        if let Some(sources) = refs.get(key) {
            row["status"] = json!("referenced");
            row["sources"] = json!(sources);
        } else if let Some(sources) = dynamic.get(&key.0) {
            row["status"] = json!("unknown");
            row["sources"] = json!(sources);
        } else {
            row["status"] = json!(if skipped.is_empty() {
                "candidate"
            } else {
                "unknown"
            });
        }
        rows.push(row);
    }
    json!({"definitions":rows,"incomplete":skipped})
}
