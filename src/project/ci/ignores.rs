use super::*;

pub(in crate::project) struct Rule {
    file: String,
    line: usize,
    pub(in crate::project) category: String,
    target: String,
    pub(in crate::project) matcher: Regex,
    at: Option<usize>,
    name: Option<String>,
    reason: String,
}

// 解析後の検出だけを除外する。除外したファイルを入口にすると、依存先の未使用まで隠れる。
pub(super) fn apply(g: &Graph, rows: &mut BTreeSet<Finding>) -> Result<Vec<Value>> {
    let mut rules = Vec::new();
    let mut invalid = Vec::new();
    let list = ".unused-check-ignore";
    if g.files.contains(list) {
        let text = read(list)?;
        for (i, raw) in text.lines().enumerate() {
            let raw = raw.trim();
            if raw.is_empty() || raw.starts_with('#') {
                continue;
            }
            let Some((spec, why)) = raw.split_once(" #") else {
                invalid.push((list, i + 1, "missing ignore reason"));
                continue;
            };
            if let Some(rule) = parse(spec, why, i + 1)? {
                rules.push(rule);
            } else {
                invalid.push((list, i + 1, "invalid ignore selector, target or reason"));
            }
        }
    }
    for (file, line, reason) in &g.directives {
        if reason.is_empty() {
            invalid.push((file, *line, "missing ignore reason"));
            continue;
        }
        rules.push(Rule {
            file: file.clone(),
            line: *line,
            category: "files".into(),
            target: file.clone(),
            matcher: Regex::new(&format!("^{}$", regex::escape(file)))?,
            at: None,
            name: None,
            reason: reason.clone(),
        });
    }
    let ignores = apply_rules(rules, rows);
    for (file, line, detail) in invalid {
        rows.insert((false, "ignore".into(), file.into(), line, detail.into()));
    }
    Ok(ignores)
}

pub(in crate::project) fn apply_rules(
    rules: Vec<Rule>,
    rows: &mut BTreeSet<Finding>,
) -> Vec<Value> {
    let mut ignores = Vec::new();
    for rule in rules {
        let before = rows.len();
        rows.retain(|(_, kind, file, line, detail)| {
            !(kind == &rule.category
                && rule.matcher.is_match(file)
                && rule.at.is_none_or(|n| n == *line)
                && rule.name.as_ref().is_none_or(|s| s == detail))
        });
        let count = before - rows.len();
        ignores.push(json!({"file":rule.file,"line":rule.line,"category":rule.category,"target":rule.target,"at":rule.at,"name":rule.name,"reason":rule.reason,"matches":count,"review":count==0}));
    }
    ignores
}

// 通常モードでも理由と分類をパスの一部として扱わない。
pub(in crate::project) fn parse(spec: &str, why: &str, line: usize) -> Result<Option<Rule>> {
    let (selector, target) = spec
        .trim()
        .split_once(' ')
        .unwrap_or(("files", spec.trim()));
    let (selector, name) = selector
        .split_once('=')
        .map_or((selector, None), |(a, b)| (a, Some(b)));
    let (category, at) = selector.split_once(':').map_or((selector, None), |(a, b)| {
        (a, Some(b.parse::<usize>().unwrap_or(0)))
    });
    let target = target.trim();
    if why.trim().is_empty()
        || target.is_empty()
        || target.starts_with(['!', '/'])
        || target.contains("..")
        || target.contains(['[', ']', '{', '}', '\\', ':'])
        || !target.contains(|c: char| c.is_alphanumeric())
        || (category.starts_with("css") && name.is_none())
        || (category.starts_with("local") && (at.is_none() || name.is_none()))
        || !matches!(
            category,
            "files"
                | "uncertain"
                | "unresolved"
                | "cycles"
                | "dependencies"
                | "devDependencies"
                | "unlisted"
                | "optionalPeerDependencies"
                | "subpaths"
                | "catalog"
                | "catalogReferences"
                | "exports"
                | "types"
                | "nsExports"
                | "nsTypes"
                | "enumMembers"
                | "namespaceMembers"
                | "duplicates"
                | "binaries"
                | "local"
                | "localImport"
                | "cssClassToken"
                | "cssClass"
                | "cssId"
                | "cssProperty"
                | "cssKeyframes"
        )
        || (category == "files" && (at.is_some() || name.is_some()))
        || at == Some(0)
        || name == Some("")
        || (category != "files" && at.is_none() && name.is_none())
        || (category != "files" && target.contains(['*', '?']))
    {
        return Ok(None);
    }
    Ok(Some(Rule {
        file: ".unused-check-ignore".into(),
        line,
        category: category.into(),
        target: target.into(),
        matcher: glob_pattern(target)?,
        at,
        name: name.map(String::from),
        reason: why.trim().into(),
    }))
}
