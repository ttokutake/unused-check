// 画面で付ける名前と、CSS・DOM・テストが読む名前を別々に集める。
use super::*;
use oxc_ast::ast::{BindingPattern, CallExpression, IdentifierReference};

#[derive(Default)]
pub(super) struct Tokens {
    assigned: BTreeSet<(String, usize)>,
    reads: BTreeSet<(String, usize)>,
    pub(super) unknown: BTreeSet<usize>,
}

impl Tokens {
    pub(super) fn assign(&mut self, text: &str, line: usize) {
        static TOKEN: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_-]*$").unwrap());
        for (i, row) in text.split('\n').enumerate() {
            for name in row.split_ascii_whitespace().filter(|n| TOKEN.is_match(n)) {
                self.assigned.insert((name.into(), line + i));
            }
        }
    }

    pub(super) fn selector(&mut self, selector: &str, line: usize) {
        static CLASS: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\.([a-zA-Z_][\w-]*)").unwrap());
        static ATTR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?i)\[\s*class\s*(?:~?=\s*(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*\])?"#)
                .unwrap()
        });
        static ATTRIBUTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]").unwrap());
        for m in CLASS.captures_iter(&ATTRIBUTE.replace_all(selector, " ")) {
            self.reads.insert((m[1].into(), line));
        }
        for m in ATTR.captures_iter(selector) {
            if let Some(v) = m.iter().skip(1).flatten().next() {
                self.reads.extend(
                    v.as_str()
                        .split_ascii_whitespace()
                        .map(|k| (k.into(), line)),
                );
            } else {
                self.unknown.insert(line);
            }
        }
        if selector.contains(['\\', '\0']) {
            self.unknown.insert(line);
        }
    }

    pub(super) fn call(
        &mut self,
        c: &CallExpression,
        method: &str,
        sem: &Semantic,
        line: impl Fn() -> usize,
    ) {
        let Expression::StaticMemberExpression(m) = &c.callee else {
            return;
        };
        // テストが挿入する既知の CSS も消費側。URL や計算値は保留する。
        if method == "addStyleTag"
            && let Some(Argument::ObjectExpression(obj)) = c.arguments.first()
            && let [ObjectPropertyKind::ObjectProperty(prop)] = obj.properties.as_slice()
            && prop.key.static_name().is_some_and(|k| k == "content")
            && let [css] = values(&prop.value, 6, Some(sem)).as_slice()
            && !css.contains('\0')
            && !css.to_ascii_lowercase().contains("@import")
        {
            let mut sheet = Facts::default();
            sheet.sheet(css, line());
            self.reads.extend(sheet.tokens.reads);
            self.unknown.extend(sheet.tokens.unknown);
            return;
        }
        let list = matches!(&m.object,Expression::StaticMemberExpression(o) if o.property.name=="classList");
        let direct = matches!(
            method,
            "getElementsByClassName" | "toHaveClass" | "toContainClass"
        ) || (list && matches!(method, "contains" | "remove" | "replace" | "toggle"));
        if !direct
            && !matches!(
                method,
                "querySelector"
                    | "querySelectorAll"
                    | "matches"
                    | "closest"
                    | "locator"
                    | "waitForSelector"
                    | "isVisible"
                    | "$"
                    | "$$"
                    | "$eval"
                    | "$$eval"
            )
        {
            if matches!(method, "insertRule" | "replaceSync" | "addStyleTag")
                || (matches!(method, "getAttribute" | "hasAttribute")
                    && matches!(c.arguments.first(),Some(Argument::StringLiteral(v)) if v.value=="class"))
            {
                self.unknown.insert(line());
            }
            return;
        }
        let count = if list && method == "remove" {
            c.arguments.len()
        } else {
            1
        };
        for arg in c.arguments.iter().take(count) {
            let Some(e) = arg.as_expression() else {
                self.unknown.insert(line());
                continue;
            };
            for v in selectors(e, sem) {
                if direct {
                    if v.contains('\0') {
                        self.unknown.insert(line());
                    }
                    self.reads
                        .extend(v.split_ascii_whitespace().map(|k| (k.into(), line())));
                } else {
                    self.selector(&v, line());
                }
            }
        }
    }
}

// ローカル関数の引数は、全参照が直接呼び出しの場合だけ展開する。
fn arguments(id: &IdentifierReference, sem: &Semantic) -> Option<Vec<String>> {
    let AstKind::FormalParameter(p) = proof::binding(sem, id)? else {
        return None;
    };
    let BindingPattern::BindingIdentifier(param) = &p.pattern else {
        return None;
    };
    if sem.scoping().symbol_is_mutated(param.symbol_id.get()?) || p.initializer.is_some() {
        return None;
    }
    let mut parents = sem.nodes().ancestor_kinds(p.node_id.get());
    let AstKind::FormalParameters(params) = parents.next()? else {
        return None;
    };
    let index = params.items.iter().position(|item| item.span == p.span)?;
    let symbol = match parents.next()? {
        AstKind::Function(f) if f.is_function_declaration() => f.id.as_ref()?.symbol_id.get()?,
        AstKind::ArrowFunctionExpression(_) => {
            let AstKind::VariableDeclarator(v) = parents.next()? else {
                return None;
            };
            v.id.get_binding_identifier()?.symbol_id.get()?
        }
        _ => return None,
    };
    if sem.scoping().symbol_scope_id(symbol) == sem.scoping().root_scope_id() {
        return None;
    }
    let mut out = vec![];
    for r in sem.symbol_references(symbol) {
        let AstKind::CallExpression(c) = sem.nodes().parent_kind(r.node_id()) else {
            return None;
        };
        if c.callee.span() != sem.reference_span(r)
            || c.arguments
                .iter()
                .take(index)
                .any(|a| matches!(a, Argument::SpreadElement(_)))
        {
            return None;
        }
        out.extend(values(
            c.arguments.get(index)?.as_expression()?,
            6,
            Some(sem),
        ));
        if out.len() > 64 {
            return None;
        }
    }
    (!out.is_empty()).then_some(out)
}
fn selectors(e: &Expression, sem: &Semantic) -> Vec<String> {
    if let Expression::Identifier(id) = e
        && let Some(v) = arguments(id, sem)
    {
        return v;
    }
    let mut result = values(e, 8, Some(sem));
    if let Expression::TemplateLiteral(t) = e
        && let [expr] = t.expressions.as_slice()
        && let [v] = result.as_slice()
        && v.contains('\0')
    {
        if let Expression::Identifier(id) = expr
            && let Some(args) = arguments(id, sem)
        {
            return args.iter().map(|s| v.replace('\0', s)).collect();
        }
        // 属性値・子番号の補間はクラス名の補間とは区別する。
        static SLOT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"\[(?:data-[\w-]+|src)=["']\x00["']\]|:nth-child\(\x00\)"#).unwrap()
        });
        result = vec![SLOT.replace_all(v, "").into_owned()];
    }
    result
}

pub(super) fn check(
    g: &Graph,
    facts: &BTreeMap<String, Facts>,
    used: &BTreeSet<&String>,
    seen: &BTreeSet<String>,
    skipped: &BTreeSet<String>,
    deferred: &mut Vec<Value>,
    findings: &mut BTreeSet<ci::Finding>,
) -> Vec<Value> {
    let mut consumers = BTreeMap::<&str, Vec<Value>>::new();
    let mut unknown = vec![];
    let mut incomplete = skipped.clone();
    for file in &g.files {
        if file.rsplit('/').next().is_some_and(|base| {
            base.starts_with("tailwind.config.") || base.starts_with("uno.config.")
        }) {
            incomplete.insert(file.clone());
        }
    }
    for (path, pkg) in &g.manifests {
        if ["dependencies", "devDependencies", "peerDependencies"]
            .iter()
            .any(|k| {
                pkg[k].as_object().is_some_and(|deps| {
                    deps.keys().any(|d| {
                        matches!(
                            d.as_str(),
                            "tailwindcss"
                                | "unocss"
                                | "@unocss/vite"
                                | "bootstrap"
                                | "windicss"
                                | "styled-components"
                                | "@emotion/react"
                        ) || d.starts_with("@tailwindcss/")
                    })
                })
            })
        {
            incomplete.insert(path.clone());
        }
    }
    for (file, f) in facts {
        if !used.contains(file) {
            continue;
        }
        let screen = seen.contains(file);
        if !screen && !script(file) {
            continue;
        }
        for (name, line) in &f.tokens.reads {
            consumers
                .entry(name)
                .or_default()
                .push(json!({"file":file,"line":line}));
        }
        for line in &f.tokens.unknown {
            unknown.push(json!({"file":file,"line":line}));
        }
        if screen && g.manifests[g.owner(file)]["private"] != true {
            incomplete.insert(g.owner(file).into());
        }
    }
    let mut rows = vec![];
    for file in seen {
        let Some(f) = facts.get(file) else { continue };
        if !used.contains(file) {
            continue;
        }
        for (name, line) in &f.tokens.assigned {
            let mut row = json!({"kind":"classToken","file":file,"line":line,"name":name});
            if let Some(sources) = consumers.get(name.as_str()) {
                row["status"] = json!("referenced");
                row["sources"] = json!(sources);
            } else if !unknown.is_empty() || !incomplete.is_empty() {
                row["status"] = json!("unknown");
                row["sources"] = json!(&unknown[..unknown.len().min(16)]);
                row["incomplete"] = json!(incomplete);
                deferred.push(row.clone());
            } else {
                row["status"] = json!("candidate");
                findings.insert((
                    false,
                    "cssClassToken".into(),
                    file.clone(),
                    *line,
                    name.clone(),
                ));
            }
            rows.push(row);
        }
    }
    rows
}
