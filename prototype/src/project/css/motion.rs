// 短縮形では同じ単語でも、対応する成分が既に埋まっていれば名前になり得る。
use super::*;
use oxc_ast::ast::{AssignmentTarget, ObjectPropertyKind};

fn component(token: &str) -> Option<&'static str> {
    match token {
        "ease" | "linear" | "ease-in" | "ease-out" | "ease-in-out" | "step-start" | "step-end" => {
            Some("timing")
        }
        "normal" | "reverse" | "alternate" | "alternate-reverse" => Some("direction"),
        "none" | "forwards" | "backwards" | "both" => Some("fill"),
        "running" | "paused" => Some("state"),
        "infinite" => Some("iterations"),
        _ => None,
    }
}

// 関数内の空白やコンマは区切りにしない。変数の展開や壊れた構文は保留する。
fn names(value: &str, short: bool, result: &mut Vec<String>) -> Option<()> {
    static NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?(?:ms|s)?$").unwrap());
    static IDENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?[_a-zA-Z][\w-]*$").unwrap());
    let mut complete = true;
    let mut slots = BTreeSet::new();
    let mut depth = 0usize;
    let mut start = 0;
    for (end, ch) in value.char_indices().chain([(value.len(), ',')]) {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.checked_sub(1)?,
            ',' | ' ' | '\n' | '\r' | '\t' | '\x0c' if depth == 0 => {
                let raw = &value[start..end];
                start = end + 1;
                let lower = raw.to_ascii_lowercase();
                let token = lower.as_str();
                if !raw.is_empty()
                    && !matches!(
                        token,
                        "inherit" | "initial" | "unset" | "revert" | "revert-layer"
                    )
                {
                    if raw.len() > 2
                        && raw.starts_with(['"', '\''])
                        && raw.as_bytes().first() == raw.as_bytes().last()
                        && IDENT.is_match(&raw[1..raw.len() - 1])
                    {
                        result.push(raw[1..raw.len() - 1].to_owned());
                    } else if short
                        && (NUMBER.is_match(token)
                            || token.starts_with("steps(")
                            || token.starts_with("cubic-bezier(")
                            || token.starts_with("linear("))
                    {
                        if token.ends_with(')') {
                            slots.insert("timing");
                        } else if !token.ends_with('s') {
                            slots.insert("iterations");
                        }
                    } else if !IDENT.is_match(raw) {
                        complete = false;
                    } else if !(short && component(token).is_some_and(|c| slots.insert(c)))
                        && token != "none"
                    {
                        result.push(raw.to_owned());
                    }
                }
                if ch == ',' {
                    slots.clear()
                }
            }
            _ => {}
        }
    }
    (depth == 0 && complete).then_some(())
}

impl Facts {
    fn motion(&mut self, property: &str, value: &str, n: usize) {
        let via = match property {
            "animation" => "animation",
            "animation-name" | "animationName" => "animation-name",
            _ => return,
        };
        let value = value.trim().strip_suffix("!important").unwrap_or(value);
        let mut found = vec![];
        if names(value, via == "animation", &mut found).is_none() {
            self.unknown.insert(("keyframes", n));
        }
        for name in found {
            self.reference("keyframes", &name, n, via);
        }
    }

    pub(super) fn declaration(&mut self, text: &str, n: usize) {
        if let Some((prop, value)) = text.split_once(':') {
            self.motion(&prop.trim().to_ascii_lowercase(), value, n)
        }
    }

    fn js_motion(&mut self, prop: &str, value: &Expression, n: usize) {
        if matches!(prop, "animation" | "animation-name" | "animationName") {
            for v in values(value, 8, None) {
                self.motion(prop, &v, n)
            }
        }
    }

    pub(super) fn style_object(&mut self, e: &Expression, n: usize, depth: u8, sem: &Semantic) {
        match e.without_parentheses() {
            Expression::ConditionalExpression(c) if depth > 0 => {
                self.style_object(&c.consequent, n, depth - 1, sem);
                self.style_object(&c.alternate, n, depth - 1, sem);
            }
            Expression::Identifier(i) if i.name == "undefined" => {}
            Expression::NullLiteral(_) => {}
            Expression::ObjectExpression(obj) => {
                for p in &obj.properties {
                    if let ObjectPropertyKind::ObjectProperty(p) = p
                        && let Some(name) = p.key.static_name()
                    {
                        self.js_motion(name.as_str().unwrap_or(""), &p.value, n);
                        self.style_value(&p.value, n, sem);
                    } else {
                        self.unknown.extend([("property", n), ("keyframes", n)])
                    }
                }
            }
            _ => self.unknown.extend([("property", n), ("keyframes", n)]),
        }
    }

    pub(super) fn js_style(&mut self, node: AstKind, line: &impl Fn() -> usize) {
        match node {
            AstKind::AssignmentExpression(a)
                if let AssignmentTarget::StaticMemberExpression(m) = &a.left
                    && let Expression::StaticMemberExpression(obj) = &m.object
                    && obj.property.name == "style" =>
            {
                self.js_motion(m.property.name.as_str(), &a.right, line())
            }
            AstKind::CallExpression(c)
                if let Expression::StaticMemberExpression(method) = &c.callee
                    && method.property.name == "setProperty"
                    && let Expression::StaticMemberExpression(obj) = &method.object
                    && obj.property.name == "style"
                    && let Some(Argument::StringLiteral(prop)) = c.arguments.first()
                    && let Some(v) = c.arguments.get(1).and_then(|v| v.as_expression()) =>
            {
                self.js_motion(prop.value.as_str().unwrap_or(""), v, line())
            }
            _ => {}
        }
    }
}
