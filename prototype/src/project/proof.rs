// 名前だけで判定せず、同一スコープ内の束縛と初期化式を確認する。
use oxc_ast::{AstKind, ast::*};
use oxc_semantic::Semantic;
use regex::Regex;
use std::sync::LazyLock;

// 単純なリテラル設定のみ採用する。計算された設定を既定の公開先と取り違えない。
pub(super) fn vite_layout(text: &str) -> Option<(String, Option<String>)> {
    let body = text
        .trim()
        .strip_prefix("export default")?
        .trim()
        .trim_end_matches(';')
        .trim();
    let body = body
        .strip_prefix("defineConfig(")
        .and_then(|v| v.strip_suffix(')'))
        .unwrap_or(body);
    let mut root = String::new();
    let mut public = Some("public".to_owned());
    let mut seen = std::collections::BTreeSet::new();
    for prop in body
        .trim()
        .strip_prefix('{')?
        .strip_suffix('}')?
        .trim()
        .trim_end_matches(',')
        .split(',')
    {
        if prop.trim().is_empty() {
            continue;
        }
        let (key, v) = prop.split_once(':')?;
        let key = key.trim();
        if !seen.insert(key) {
            return None;
        }
        if key == "publicDir" && v.trim() == "false" {
            public = None;
            continue;
        }
        let v = v.trim();
        let quote = v.chars().next()?;
        if !matches!(quote, '\'' | '"') {
            return None;
        }
        let path = v.strip_prefix(quote)?.strip_suffix(quote)?;
        let path = path
            .strip_prefix("./")
            .unwrap_or(path)
            .trim_end_matches('/');
        if path.split('/').any(|s| {
            s.is_empty()
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        }) {
            return None;
        }
        match key {
            "root" => root = format!("{path}/"),
            "publicDir" => public = Some(path.into()),
            _ => return None,
        }
    }
    let dir = public.map(|dir| format!("{root}{dir}"));
    Some((root, dir))
}

// 明示参照と暗黙アイコンの判定で同じ属性を読む。ほかの属性値の中の href は拾わない。
pub(super) fn html_references(html: &str) -> impl Iterator<Item = (&str, &str)> {
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)<(link|script|img|source)(\s(?:[^"'>]|"[^"]*"|'[^']*')*)>"#).unwrap()
    });
    static ATTR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"\s+([^\s"'=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#).unwrap()
    });
    TAG.captures_iter(html).filter_map(|tag| {
        let link = tag[1].eq_ignore_ascii_case("link");
        let mut url = None;
        let mut rel = None;
        for attr in ATTR.captures_iter(tag.get(2)?.as_str()) {
            let key = &attr[1];
            let value = attr.iter().skip(2).flatten().next()?.as_str().trim();
            if key.eq_ignore_ascii_case(if link { "href" } else { "src" }) {
                url.get_or_insert(value);
            } else if link && key.eq_ignore_ascii_case("rel") {
                rel.get_or_insert(value);
            }
        }
        url.filter(|v| !v.is_empty())
            .map(|v| (v, rel.unwrap_or("")))
    })
}

pub(super) fn implicit_icons(html: &str) -> super::Result<Vec<&'static str>> {
    let inert = Regex::new(
        r"(?is)<template\b[^>]*>.*?</template\s*>|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>",
    )?;
    let clean = inert.replace_all(html, " ");
    let mut icons = vec![
        ("icon", "favicon.ico"),
        ("apple-touch-icon", "apple-touch-icon.png"),
    ];
    for (_, rel) in html_references(&clean) {
        icons.retain(|(key, _)| {
            !rel.split_ascii_whitespace()
                .any(|t| t.eq_ignore_ascii_case(key))
        });
    }
    Ok(icons.into_iter().map(|(_, name)| name).collect())
}

pub(super) fn binding<'a>(sem: &Semantic<'a>, id: &IdentifierReference) -> Option<AstKind<'a>> {
    let scope = sem.scoping();
    let sym = scope.get_reference(id.reference_id.get()?).symbol_id()?;
    Some(sem.nodes().kind(scope.symbol_declaration(sym)))
}

pub(super) fn init<'a>(sem: &Semantic<'a>, id: &IdentifierReference) -> Option<&'a Expression<'a>> {
    let AstKind::VariableDeclarator(v) = binding(sem, id)? else {
        return None;
    };
    if !matches!(sem.nodes().parent_kind(v.node_id.get()),AstKind::VariableDeclaration(d) if d.kind.is_const())
        || !matches!(v.id, BindingPattern::BindingIdentifier(_))
        || v.span.end > id.span.start
    {
        return None;
    }
    v.init.as_ref()
}

fn builtin(sem: &Semantic, c: &CallExpression, module: &str, name: &str) -> bool {
    let Expression::Identifier(id) = &c.callee else {
        return false;
    };
    let Some(AstKind::ImportSpecifier(b)) = binding(sem, id) else {
        return false;
    };
    let AstKind::ImportDeclaration(d) = sem.nodes().parent_kind(b.node_id.get()) else {
        return false;
    };
    !d.import_kind.is_type()
        && !b.import_kind.is_type()
        && b.imported.name() == name
        && d.source
            .value
            .as_str()
            .is_some_and(|s| s.strip_prefix("node:").unwrap_or(s) == module)
}

// mkdtempSync が新規に作るディレクトリの下だけ。親への移動、任意の変数や別の join は不可。
pub(super) fn temporary(sem: &Semantic, e: &Expression, depth: u8) -> bool {
    if depth == 0 {
        return false;
    }
    if let Expression::Identifier(id) = e {
        return init(sem, id).is_some_and(|v| temporary(sem, v, depth - 1));
    }
    let Expression::CallExpression(c) = e else {
        return false;
    };
    let Some((first, rest)) = c.arguments.split_first() else {
        return false;
    };
    let Some(base) = first.as_expression() else {
        return false;
    };
    let safe = |a: &Argument| {
        matches!(a,Argument::StringLiteral(l) if l.value.as_str().is_some_and(|s|
        !s.is_empty()&&s!="."&&s!=".."&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b"._-".contains(&b))))
    };
    if builtin(sem, c, "path", "join") {
        return !rest.is_empty() && rest.iter().all(safe) && temporary(sem, base, depth - 1);
    }
    let Expression::CallExpression(join) = base else {
        return false;
    };
    builtin(sem, c, "fs", "mkdtempSync")
        && rest.is_empty()
        && builtin(sem, join, "path", "join")
        && matches!(join.arguments.as_slice(),[Argument::CallExpression(tmp),prefix] if
            builtin(sem,tmp,"os","tmpdir") && tmp.arguments.is_empty() && safe(prefix))
}

pub(super) fn object_url(sem: &Semantic, e: &Expression) -> bool {
    let e = match e {
        Expression::Identifier(id) => init(sem, id),
        _ => Some(e),
    };
    matches!(e,Some(Expression::CallExpression(c)) if matches!(&c.callee,
      Expression::StaticMemberExpression(m) if m.property.name=="createObjectURL" &&
        matches!(&m.object,Expression::Identifier(id) if id.name=="URL" && sem.is_reference_to_global_variable(id))))
}

// 補間前にホストまで確定し、パス開始の / がある場合だけを認める。
pub(super) fn web(s: &str) -> bool {
    static HTTP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^https?://(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/").unwrap());
    HTTP.is_match(s)
}
pub(super) fn template(t: &TemplateLiteral) -> Option<&'static str> {
    let prefix = t.quasis.first()?.value.cooked?.as_str()?;
    if prefix.starts_with('#') {
        Some("fragment")
    } else if web(prefix) {
        Some("absolute-http")
    } else {
        None
    }
}

// ファイルの解析順に依存しないよう、参照元・先を後で突き合わせる。
pub(super) fn imported(
    sem: &Semantic,
    id: &IdentifierReference,
    targets: &std::collections::BTreeMap<String, String>,
) -> Option<(String, String)> {
    let AstKind::ImportSpecifier(b) = binding(sem, id)? else {
        return None;
    };
    let AstKind::ImportDeclaration(d) = sem.nodes().parent_kind(b.node_id.get()) else {
        return None;
    };
    let spec = d.source.value.as_str()?;
    if b.import_kind.is_type()
        || d.import_kind.is_type()
        || !spec.starts_with('.')
        || spec.contains(['?', '#'])
    {
        return None;
    }
    Some((targets.get(spec)?.clone(), b.imported.name().to_string()))
}

pub(super) fn build_step(script: &str, writer: &str) -> Option<usize> {
    let mut result = None;
    for (i, step) in script.split("&&").enumerate() {
        let step = step.trim();
        if step.is_empty()
            || !step
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b" /._-".contains(&b))
        {
            return None;
        }
        let mut words = step.split_ascii_whitespace();
        if words.next() == Some("node")
            && let Some(path) = words.next()
            && path.strip_prefix("./").unwrap_or(path) == writer
            && words.next().is_none()
        {
            if result.is_some() {
                return None;
            }
            result = Some(i + 1);
        }
    }
    result
}

#[derive(Ord, PartialOrd, PartialEq, Eq)]
pub(super) struct Hint {
    pub file: String,
    pub line: usize,
    pub kind: &'static str,
    prefix: String,
    suffix: String,
}
impl Hint {
    // 補間は一つに限定し、前後の固定部分が一致する候補にだけ紐付ける。
    pub(super) fn new(
        file: &str,
        line: usize,
        kind: &'static str,
        t: &TemplateLiteral,
        base: &str,
    ) -> Option<Self> {
        let [first, last] = t.quasis.as_slice() else {
            return None;
        };
        let prefix = first.value.cooked?.as_str()?;
        let suffix = last.value.cooked?.as_str()?;
        if prefix.contains(['\\', ':', '?', '#'])
            || suffix.contains(['\\', ':', '?', '#'])
            || prefix.starts_with("//")
            || prefix.contains("..")
            || suffix.contains("..")
            || prefix.is_empty() && suffix.is_empty()
        {
            return None;
        }
        if kind == "module" && !prefix.starts_with("./") {
            return None;
        }
        if kind == "read" && prefix.starts_with('/') {
            return None;
        }
        let prefix = prefix
            .strip_prefix("./")
            .unwrap_or(prefix)
            .trim_start_matches('/');
        let prefix = if base.is_empty() {
            prefix.into()
        } else {
            format!("{base}/{prefix}")
        };
        Some(Self {
            file: file.into(),
            line,
            kind,
            prefix,
            suffix: suffix.into(),
        })
    }
    // 作業場所だけが不明な場合は固定の相対パスを残す。部分的な名前一致は除く。
    pub(super) fn script(file: &str, line: usize, arg: &str) -> Option<Self> {
        if arg.starts_with('-') || arg.contains(['$', '*', '?', '#', '[', ']', '`', '{', '}']) {
            return None;
        }
        let suffix = super::relative_output("", arg)?;
        if suffix.is_empty() || arg.ends_with('/') {
            return None;
        }
        Some(Self {
            file: file.into(),
            line,
            kind: "script",
            prefix: String::new(),
            suffix,
        })
    }
    pub(super) fn matches(&self, path: &str) -> bool {
        if self.kind == "script" {
            return path
                .strip_suffix(&self.suffix)
                .is_some_and(|base| base.is_empty() || base.ends_with('/'));
        }
        path.strip_prefix(&self.prefix)
            .is_some_and(|s| s.ends_with(&self.suffix))
    }
}

// 生成コード全体を推測せず、固定の宣言と JSON の挿入が一つだけの形に限定する。
pub(super) fn map_export(sem: &Semantic, value: &Argument) -> Option<String> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*export\s+const\s+([a-zA-Z_$][\w$]*)\s*=\s*new\s+Map\s*\(\s*$").unwrap()
    });
    let Argument::TemplateLiteral(body) = value else {
        return None;
    };
    let [head, tail] = body.quasis.as_slice() else {
        return None;
    };
    let [Expression::CallExpression(call)] = body.expressions.as_slice() else {
        return None;
    };
    let Expression::StaticMemberExpression(member) = &call.callee else {
        return None;
    };
    if call.optional
        || member.optional
        || member.property.name != "stringify"
        || !matches!(&member.object,Expression::Identifier(id) if id.name=="JSON" && sem.is_reference_to_global_variable(id))
        || !matches!(call.arguments.as_slice(), [Argument::Identifier(_)])
        || tail.value.cooked.as_ref()?.as_str()?.trim() != ");"
    {
        return None;
    }
    Some(PREFIX.captures(head.value.cooked.as_ref()?.as_str()?)?[1].to_string())
}

// 実際の子プロセス呼び出しで、Node の最初の引数になるスクリプトだけを追う。
// パスを組み立てただけの値や、作業用ディレクトリにある同名ファイルは含めない。
pub(super) fn node_scripts(sem: &Semantic, call: &CallExpression, source: &str) -> Vec<String> {
    use oxc_span::GetSpan;
    let Some(Argument::ArrayExpression(argv)) = call.arguments.get(1) else {
        return vec![];
    };
    let Some(first) = argv.elements.first() else {
        return vec![];
    };
    let Some(command) = call.arguments.first().and_then(Argument::as_expression) else {
        return vec![];
    };
    let script = |cmd: &Expression, arg: &ArrayExpressionElement| -> Option<String> {
        let Expression::StaticMemberExpression(m) = cmd else {
            return None;
        };
        if m.property.name != "execPath"
            || !matches!(&m.object,Expression::Identifier(id) if id.name=="process" && sem.is_reference_to_global_variable(id))
        {
            return None;
        }
        let ArrayExpressionElement::CallExpression(join) = arg else {
            return None;
        };
        let [Argument::Identifier(base), Argument::StringLiteral(file)] = join.arguments.as_slice()
        else {
            return None;
        };
        let Expression::CallExpression(dir) = init(sem, base)? else {
            return None;
        };
        let [Argument::CallExpression(url)] = dir.arguments.as_slice() else {
            return None;
        };
        if !builtin(sem, join, "path", "join")
            || !builtin(sem, dir, "path", "dirname")
            || !builtin(sem, url, "url", "fileURLToPath")
            || url.arguments.len() != 1
            || url.arguments[0].span().source_text(source) != "import.meta.url"
        {
            return None;
        }
        let path = file.value.as_str()?;
        (super::script(path)).then(|| path.to_owned())
    };
    if let Some(file) = script(command, first) {
        return vec![file];
    }
    // for (const [cmd,...args] of [[process.execPath, ...]]) の両方の束縛が一致する場合。
    let (Expression::Identifier(cmd), ArrayExpressionElement::SpreadElement(spread)) =
        (command, first)
    else {
        return vec![];
    };
    let Expression::Identifier(args) = &spread.argument else {
        return vec![];
    };
    let symbol = |id: &IdentifierReference| {
        sem.scoping()
            .get_reference(id.reference_id.get()?)
            .symbol_id()
    };
    for node in sem.nodes().ancestor_kinds(call.node_id.get()) {
        if let AstKind::ForOfStatement(loop_) = node
            && let ForStatementLeft::VariableDeclaration(d) = &loop_.left
            && d.kind.is_const()
            && let [decl] = d.declarations.as_slice()
            && let BindingPattern::ArrayPattern(p) = &decl.id
            && let [ArrayPatternElement::BindingIdentifier(head)] = p.elements.as_slice()
            && let Some(rest) = &p.rest
            && let BindingPattern::BindingIdentifier(tail) = &rest.argument
            && symbol(cmd) == head.symbol_id.get()
            && symbol(args) == tail.symbol_id.get()
            && let Expression::ArrayExpression(rows) = &loop_.right
        {
            return rows
                .elements
                .iter()
                .filter_map(|row| {
                    let ArrayExpressionElement::ArrayExpression(cells) = row else {
                        return None;
                    };
                    script(
                        cells.elements.first()?.as_expression()?,
                        cells.elements.get(1)?,
                    )
                })
                .collect();
        }
    }
    vec![]
}
