// Vite の既定ビルドに絞る。除外しても不明な入力があれば確度は上げない。
use super::*;
use std::sync::LazyLock;

fn source(f: &str) -> bool {
    private_source(f)
        || f.strip_suffix('x').is_some_and(|base| {
            (base.ends_with(".ts") || base.ends_with(".js")) && private_source(base)
        })
}

pub(crate) fn image(f: &str) -> bool {
    f.starts_with("src/assets/")
        && f.rsplit_once('.').is_some_and(|(stem, ext)| {
            matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "svg")
                && private_source(&format!("{stem}.js"))
        })
}

// 同階層の静的な @import と url() を、実際に解決した辺で照合する。
// 認識できない関数、エスケープ、コメント、メディア規則は要確認のままにする。
fn simple_style(g: &Graph, file: &str) -> bool {
    static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"@import\s+(?:"\./([\w-]+\.css)"|'\./([\w-]+\.css)')\s*;"#).unwrap()
    });
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"url\(\s*(?:"\./([\w-]+\.(?:png|svg|webp))(?:#[\w-]+)?"|'\./([\w-]+\.(?:png|svg|webp))(?:#[\w-]+)?'|\./([\w-]+\.(?:png|svg|webp))(?:#[\w-]+)?)\s*\)"#
    ).unwrap()
    });
    static SIMPLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"\A(?:\s*\.[A-Za-z_-][\w-]*(?::hover)?(?:\s*,\s*\.[A-Za-z_-][\w-]*(?::hover)?)*\s*\{(?:\s*[a-z-]+\s*:\s*[a-zA-Z0-9# .%_-]+;)+\s*\})+\s*\z",
        ).unwrap()
    });
    let Ok(text) = read(file) else {
        return false;
    };
    let resolved = |c: regex::Captures<'_>| {
        c.iter().skip(1).flatten().next().is_some_and(|m| {
            g.edges.contains(&(
                file.to_string(),
                format!("src/assets/{}", m.as_str()),
                "CSS".into(),
            ))
        })
    };
    let rules = IMPORT.replace_all(&text, "");
    IMPORT.captures_iter(&text).all(resolved)
        && URL.captures_iter(&rules).all(resolved)
        && ((!text.trim().is_empty() && rules.trim().is_empty())
            || SIMPLE.is_match(&URL.replace_all(&rules, "image")))
}

fn style(file: &str) -> bool {
    file.ends_with(".css") && fix::asset(file)
}

pub(super) fn candidate(f: &str) -> bool {
    source(f) || image(f) || style(f)
}

// 名前空間、再エクスポート、任意の呼び出し、動的参照などは要確認とする。
pub(crate) fn simple(sem: &oxc_semantic::Semantic, text: &str) -> bool {
    use AstKind::*;
    if text.contains("/**")
        || text.contains("///")
        || text.contains("@jsx")
        || text.contains("generated")
    {
        return false;
    }
    sem.nodes().iter().all(|node|match node.kind(){
        Program(_) | IdentifierName(_) | IdentifierReference(_) | BindingIdentifier(_)
        | ImportDeclaration(_) | ImportSpecifier(_) | ImportDefaultSpecifier(_)
        | VariableDeclaration(_) | VariableDeclarator(_) | EmptyStatement(_) | ExpressionStatement(_)
        | ExportDeclaration(_) | ExportDefaultDeclaration(_) | ReturnStatement(_)
        | Function(_) | FormalParameters(_) | FunctionBody(_) | ArrowFunctionExpression(_)
        | JSXElement(_) | JSXOpeningElement(_) | JSXClosingElement(_) | JSXIdentifier(_)
        | JSXText(_) | JSXExpressionContainer(_) | JSXFragment(_) | JSXOpeningFragment(_) | JSXClosingFragment(_)
        | NumericLiteral(_) | BooleanLiteral(_) | NullLiteral(_) | TSNonNullExpression(_)
        | TSTypeAliasDeclaration(_) | TSStringKeyword(_) | TSNumberKeyword(_) | TSBooleanKeyword(_) => true,
        JSXAttribute(a)=>matches!(a.name.span().source_text(text),"src"|"alt"|"className"|"id"),
        StaticMemberExpression(m)=>matches!(m.property.name.as_str(),"render"|"getElementById"),
        CallExpression(c)=>matches!(c.callee.span().source_text(text),"createRoot"|"document.getElementById")
            || matches!(&c.callee,Expression::StaticMemberExpression(m) if m.property.name=="render"),
        StringLiteral(s)=> matches!(sem.nodes().parent_kind(node.id()),ImportDeclaration(_)) ||
            s.value.as_str().is_some_and(|s|s.bytes().all(|b|b.is_ascii_alphanumeric()||b" -_".contains(&b))),
        _=>false
    })
}

pub(in crate::project) fn manifest(pkg: &Value) -> bool {
    let Some(fields) = pkg.as_object() else {
        return false;
    };
    fields.keys().all(|k| {
        matches!(
            k.as_str(),
            "name"
                | "private"
                | "description"
                | "license"
                | "version"
                | "type"
                | "packageManager"
                | "scripts"
                | "dependencies"
                | "devDependencies"
        )
    }) && pkg["scripts"]["build"] == "vite build"
        && pkg["scripts"].as_object().is_some_and(|m| {
            m.values().all(|v| {
                matches!(
                    v.as_str(),
                    Some(
                        "vite"
                            | "vite build"
                            | "vite preview"
                            | "unused-check-probe --project --ci"
                    )
                )
            })
        })
        && ["dependencies", "devDependencies"]
            .iter()
            .any(|k| pkg[*k]["vite"].is_string())
        && ["dependencies", "devDependencies"].iter().all(|k| {
            !fields.contains_key(*k)
                || pkg[*k].as_object().is_some_and(|m| {
                    m.values().all(|v| {
                        v.as_str().is_some_and(|s| {
                            !s.is_empty()
                                && s.bytes().all(|b| b.is_ascii_digit() || b"^.~".contains(&b))
                        })
                    })
                })
        })
}

pub(in crate::project) fn entry(g: &Graph) -> Option<String> {
    static HTML: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?ix)\A(?:\s|<!doctype\s+html>|</?(?:html|head|body)>|<meta\s+charset="utf-8"\s*/?>|<title>[^<]*</title>|<div\s+id="root"></div>)*<script\s+type="module"\s+src="\.?/(src/[a-z0-9_/-]+\.[jt]sx?)">\s*</script>(?:\s|</(?:body|html)>)*\z"#).unwrap()
    });
    let text = read("index.html").ok()?;
    let path = HTML.captures(&text)?.get(1)?.as_str();
    g.edges
        .contains(&("index.html".into(), path.into(), "HTML".into()))
        .then(|| path.into())
}

pub(crate) fn react_config(file: &str) -> bool {
    static CONFIG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?x)\A\s*import\s*\{\s*defineConfig\s*\}\s*from\s*["']vite["']\s*;?\s*import\s+react\s+from\s*["']@vitejs/plugin-react["']\s*;?\s*export\s+default\s+defineConfig\s*\(\s*\{\s*plugins\s*:\s*\[\s*react\(\)\s*\]\s*,?\s*\}\s*\)\s*;?\s*\z"#).unwrap()
    });
    read(file).is_ok_and(|s| CONFIG.is_match(&s))
}

// 公開先を無効にするだけの設定。独自のルートやプラグインは受け付けない。
pub(in crate::project) fn disabled_public(file: &str) -> bool {
    static CONFIG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?x)\A\s*(?:export\s+default\s*\{\s*publicDir\s*:\s*false\s*,?\s*\}|import\s*\{\s*defineConfig\s*\}\s*from\s*(?:"vite"|'vite')\s*;?\s*export\s+default\s+defineConfig\(\s*\{\s*publicDir\s*:\s*false\s*,?\s*\}\s*\))\s*;?\s*\z"#
    ).unwrap()
    });
    matches!(file, "vite.config.ts" | "vite.config.js")
        && read(file).is_ok_and(|s| CONFIG.is_match(&s))
}

pub(super) fn boundary(g: &Graph, pkg: &Value) -> std::result::Result<String, String> {
    if !manifest(pkg) {
        return Err("unsupported Vite scripts or package settings".into());
    }
    let main = entry(g).ok_or("unverified Vite module in index.html")?;
    let mut stems = BTreeSet::new();
    let mut config = false;
    for f in g.files.iter().collect::<BTreeSet<_>>() {
        if source(f) {
            if !g.vite_simple.contains(f) || !stems.insert(f.rsplit_once('.').unwrap().0) {
                return Err(format!("unsupported syntax or ambiguous module in {f}"));
            }
        } else if f.ends_with(".svg") && image(f) {
            if !g.vite_simple.contains(f) {
                return Err(format!("unverified SVG {f}"));
            }
        } else if style(f) {
            if !simple_style(g, f) {
                return Err(format!("unverified stylesheet {f}"));
            }
        } else if is_vite(f)
            && !config
            && matches!(f.as_str(), "vite.config.ts" | "vite.config.js")
            && (react_config(f) || disabled_public(f))
        {
            config = true;
        } else if !image(f)
            && !g.check_only.contains(f)
            && !matches!(
                f.as_str(),
                "index.html"
                    | "package.json"
                    | "pnpm-lock.yaml"
                    | ".node-version"
                    | ".gitignore"
                    | ".unused-check-ignore"
                    | "LICENSE"
                    | "public/favicon.ico"
                    | "public/apple-touch-icon.png"
            )
        {
            return Err(format!("unverified Vite input {f}"));
        }
    }
    if !g.missing.is_empty()
        || !g.diagnostics.is_empty()
        || !g.warnings.is_empty()
        || g.ignored.contains(&main)
    {
        return Err("incomplete Vite reference evidence".into());
    }
    Ok(main)
}

// ファイル内でも使われない単純な宣言だけを高確度とする。
pub(crate) fn leaf_symbols(g: &mut Graph, file: &str, sem: &oxc_semantic::Semantic, text: &str) {
    for n in sem.nodes().iter() {
        let AstKind::ExportDeclaration(e) = n.kind() else {
            continue;
        };
        let id = match &e.declaration {
            Declaration::VariableDeclaration(d)
                if d.declarations.len() == 1
                    && d.kind.is_const()
                    && d.declarations[0]
                        .init
                        .as_ref()
                        .is_some_and(Expression::is_literal) =>
            {
                let oxc_ast::ast::BindingPattern::BindingIdentifier(id) = &d.declarations[0].id
                else {
                    continue;
                };
                id
            }
            Declaration::TSTypeAliasDeclaration(t) => &t.id,
            _ => continue,
        };
        if let Some(sym) = id.symbol_id.get()
            && sem.symbol_references(sym).next().is_none()
        {
            let line = text[..id.span.start as usize].lines().count();
            g.vite_leaves
                .insert((file.into(), id.name.to_string()), line.max(1));
        }
    }
}
