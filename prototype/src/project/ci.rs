// The CI contract is intentionally narrower than project discovery.
use super::*;
use oxc_ast::ast::{Declaration, Program, Statement, VariableDeclaration};

pub(super) fn static_only(program: &Program, source: &str) -> bool {
    fn constants(decl: &VariableDeclaration) -> bool {
        decl.kind.is_const()
            && decl.declarations.iter().all(|d| {
                matches!(d.id, oxc_ast::ast::BindingPattern::BindingIdentifier(_))
                    && d.type_annotation.is_none()
                    && d.init.as_ref().is_some_and(Expression::is_literal)
            })
    }
    !source.contains("/**")
        && !source.contains("///")
        && !source.contains("@import")
        && program.hashbang.is_none()
        && program.body.iter().all(|stmt| match stmt {
            Statement::ImportDeclaration(_)
            | Statement::ExportAllDeclaration(_)
            | Statement::EmptyStatement(_) => true,
            Statement::ExportNamedDeclaration(_) | Statement::ExportFromDeclaration(_) => true,
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::VariableDeclaration(decl) => constants(decl),
                _ => false,
            },
            Statement::VariableDeclaration(decl) => constants(decl),
            _ => false,
        })
}

// Permit the checker itself in a read-only workflow. Treat unknown YAML,
// shell, other actions and working-directory overrides as open boundaries.
pub(super) fn check_only_workflow(text: &str) -> bool {
    let mut check = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line == "- run: unused-check-probe --project --ci" {
            check = true;
            continue;
        }
        if matches!(
            line,
            "on: pull_request"
                | "on: push"
                | "on: [push, pull_request]"
                | "permissions:"
                | "contents: read"
                | "jobs:"
                | "runs-on: ubuntu-latest"
                | "steps:"
                | "- uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803"
                | "with:"
                | "persist-credentials: false"
        ) {
            continue;
        }
        if raw.starts_with("  ")
            && !raw.starts_with("   ")
            && line.strip_suffix(':').is_some_and(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            })
        {
            continue;
        }
        return false;
    }
    check
}

fn direct_scripts(pkg: &Value, g: &Graph) -> bool {
    let Some(scripts) = pkg.get("scripts") else {
        return true;
    };
    scripts.as_object().is_some_and(|map| {
        map.values().all(|value| {
            let Some(arg) = value.as_str().and_then(|s| s.strip_prefix("node ")) else {
                return false;
            };
            let path = arg.strip_prefix("./").unwrap_or(arg);
            private_source(path) && g.roots.contains_key(path)
        })
    })
}

fn private_source(f: &str) -> bool {
    let Some(path) = f.strip_prefix("src/") else {
        return false;
    };
    let Some((stem, ext)) = path.rsplit_once('.') else {
        return false;
    };
    matches!(ext, "js" | "mjs" | "ts" | "mts")
        && stem.split('/').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                && !matches!(
                    part,
                    "tests"
                        | "test"
                        | "public"
                        | "generated"
                        | "fixtures"
                        | "__tests__"
                        | "bin"
                        | "scripts"
                        | "routes"
                        | "pages"
                )
        })
}

// A missing edge is only actionable when the entry and the entire reachable
// program fall within our closed static subset. Even suppressed uncertainty
// must not make a different finding more severe.
fn boundary<'a>(
    g: &'a Graph,
    used: &BTreeSet<&String>,
) -> std::result::Result<&'a str, &'static str> {
    let pkg = &g.manifests["package.json"];
    if pkg["private"] != true {
        return Err("public or unknown package boundary");
    }
    let main = pkg["main"].as_str().ok_or("no explicit package main")?;
    let entry = main.strip_prefix("./").unwrap_or(main);
    if !private_source(entry)
        || !used.iter().any(|f| f.as_str() == entry)
        || g.ignored.contains(entry)
    {
        return Err("unverified package main");
    }
    if !direct_scripts(pkg, g)
        || pkg.as_object().unwrap().keys().any(|k| {
            !matches!(
                k.as_str(),
                "private"
                    | "name"
                    | "version"
                    | "type"
                    | "main"
                    | "description"
                    | "license"
                    | "scripts"
            )
        })
        || g.files.iter().any(|f| {
            !private_source(f)
                && !g.check_only.contains(f)
                && !matches!(
                    f.as_str(),
                    "package.json"
                        | ".unused-check-ignore"
                        | ".gitignore"
                        | "LICENSE"
                        | ".node-version"
                )
                && !(f.starts_with("public/")
                    && f.rsplit_once('.').is_some_and(|(_, ext)| {
                        matches!(
                            ext,
                            "ico" | "png" | "jpg" | "jpeg" | "webp" | "woff" | "woff2"
                        )
                    }))
        })
    {
        return Err("additional configuration or entry conventions");
    }
    if g.warnings.iter().any(|(f, _, _)| used.contains(f))
        || !g.missing.is_empty()
        || !g.imports.is_empty()
        || !g.diagnostics.is_empty()
    {
        return Err("incomplete reference evidence");
    }
    if g.opaque.iter().any(|f| used.contains(f)) {
        return Err("unsupported reachable syntax");
    }
    Ok(entry)
}

type Finding = (bool, String, String, usize, String);

pub(super) fn report(g: &Graph, used: &BTreeSet<&String>, data: &Value, markdown: bool) -> bool {
    let scope = boundary(g, used);
    let mut rows = BTreeSet::<Finding>::new();
    let incoming: BTreeSet<_> = g.edges.iter().map(|(_, to, _)| to.as_str()).collect();
    for file in data["unused"].as_array().unwrap() {
        let f = file.as_str().unwrap();
        let proof = if !private_source(f) {
            Err("asset, implicit entry or external consumer possible")
        } else if g.opaque.contains(f) || incoming.contains(f) {
            Err("unsupported syntax or incoming reference")
        } else {
            scope
        };
        let reason = match proof {
            Ok(entry) => {
                format!("private package main {entry}, no incoming edge or reachable path")
            }
            Err(reason) => reason.to_string(),
        };
        rows.insert((proof.is_ok(), "files".into(), f.into(), 0, reason));
    }
    let mut warn = |kind: &str, file: &str, line: usize, detail: String| {
        if !g.ignored.contains(file) {
            rows.insert((false, kind.into(), file.into(), line, detail));
        }
    };
    for (file, line, reason) in &g.warnings {
        if used.contains(file) {
            if reason == "untracked read target" {
                for (_, _, path) in g
                    .untracked_reads
                    .iter()
                    .filter(|(f, n, _)| f == file && n == line)
                {
                    warn("uncertain", file, *line, format!("{reason} {path}"));
                }
            } else {
                warn("uncertain", file, *line, reason.clone());
            }
        }
    }
    for message in &g.diagnostics {
        warn("ignore", ".unused-check-ignore", 0, message.clone());
    }
    for item in data["possibleOutputs"].as_array().unwrap() {
        let stale = if item["writerModifiedAfterOutput"] == true {
            " (writer newer)"
        } else {
            ""
        };
        warn(
            "generated",
            item["file"].as_str().unwrap(),
            0,
            format!(
                "{} via {} line {} {}{stale}",
                item["output"],
                item["writer"],
                item["line"],
                item["status"].as_str().unwrap_or("unchecked")
            ),
        );
    }
    for (category, items) in data["modules"]["issues"].as_object().unwrap() {
        for item in items.as_array().unwrap() {
            warn(
                category,
                item["file"].as_str().unwrap(),
                0,
                match item.get("name").and_then(Value::as_str) {
                    Some(name) => match item.get("owner").and_then(Value::as_str) {
                        Some(owner) => format!("{owner}.{name}"),
                        None => name.into(),
                    },
                    None => item["names"].to_string(),
                },
            );
        }
    }
    for cycle in data["modules"]["cycles"].as_array().unwrap() {
        if let Some(f) = cycle
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .find(|f| !g.ignored.contains(*f))
        {
            warn("cycles", f, 0, cycle.to_string());
        }
    }
    for (file, spec) in &g.missing {
        if used.contains(file) {
            warn("unresolved", file, 0, spec.clone());
        }
    }
    let root = std::iter::once(("package.json", &data["staticImports"]));
    for (file, imports) in root.chain(
        data["workspaceImports"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.as_str(), v)),
    ) {
        for kind in [
            "dependencies",
            "devDependencies",
            "unlisted",
            "optionalPeerDependencies",
            "subpaths",
        ] {
            let values = if matches!(kind, "dependencies" | "devDependencies") {
                &imports["unusedDependencyCandidates"][kind]
            } else {
                &imports[kind]
            };
            for value in values.as_array().into_iter().flatten() {
                warn(kind, file, 0, value.as_str().unwrap().into());
            }
        }
    }
    for kind in ["catalog", "catalogReferences"] {
        for item in data["catalogs"][kind].as_array().into_iter().flatten() {
            warn(
                kind,
                "pnpm-workspace.yaml",
                0,
                item.as_str().unwrap().into(),
            );
        }
    }
    if data["catalogs"].is_null() && g.files.contains("pnpm-workspace.yaml") {
        warn(
            "uncertain",
            "pnpm-workspace.yaml",
            0,
            "unsupported catalog syntax".into(),
        );
    }
    let errors = rows.iter().filter(|r| r.0).count();
    let warnings = rows.len() - errors;
    let mut findings = Vec::new();
    if markdown {
        println!("## unused-check\n\nErrors {errors} · Warnings {warnings}\n");
    }
    for (index, (error, kind, file, line, detail)) in rows.into_iter().rev().enumerate() {
        let level = if error { "error" } else { "warning" };
        if markdown {
            if index < 60 {
                let location = if line == 0 {
                    safe(&file)
                } else {
                    format!("{} L{line}", safe(&file))
                };
                println!("- **{level}** {kind} `{location}` — `{}`", safe(&detail));
            }
        } else {
            findings.push(json!({"severity":level,"category":kind,"file":file,"line":if line==0{None}else{Some(line)},"detail":detail}));
        }
    }
    if markdown {
        if errors + warnings > 60 {
            println!("\n{} more findings in JSON.", errors + warnings - 60);
        }
    } else {
        println!(
            "{}",
            json!({"schemaVersion":1,"errors":errors,"warnings":warnings,"findings":findings})
        );
    }
    errors > 0
}

fn safe(text: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if out.len() >= 180 {
            out.push_str("...");
            break;
        }
        if b.is_ascii_alphanumeric() || b" _-./".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
