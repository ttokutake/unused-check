pub(super) mod ignores;
// The CI contract is intentionally narrower than project discovery.
pub(super) mod vite;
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

pub(super) type Finding = (bool, String, String, usize, String);

pub(super) fn report(
    g: &Graph,
    used: &BTreeSet<&String>,
    data: &Value,
    markdown: bool,
    files_only: bool,
    mode: Option<fix::Mode>,
    mut rows: BTreeSet<Finding>,
) -> Result<bool> {
    let pkg = &g.manifests["package.json"];
    let vite = pkg["private"] == true
        && g.files.contains("index.html")
        && pkg["scripts"]["build"] == "vite build";
    let scope = if vite {
        vite::boundary(g, pkg)
    } else {
        boundary(g, used).map(String::from).map_err(String::from)
    };

    let incoming: BTreeSet<_> = g.edges.iter().map(|(_, to, _)| to.as_str()).collect();
    for file in data["unused"].as_array().unwrap() {
        let f = file.as_str().unwrap();
        if vite && fix::type_leaf(g, used, f).is_ok() {
            let reason = "private React entry, isolated type-only module without inbound or outbound references";
            rows.insert((true, "files".into(), f.into(), 0, reason.into()));
            continue;
        }
        let proof = if !(if vite {
            vite::candidate(f)
        } else {
            private_source(f)
        }) {
            Err("asset, implicit entry or external consumer possible")
        } else if (!vite && g.opaque.contains(f)) || incoming.contains(f) {
            Err("unsupported syntax or incoming reference")
        } else {
            scope.as_deref().map_err(String::as_str)
        };
        let reason = match proof {
            Ok(entry) => {
                let root = if vite {
                    "private Vite index.html module"
                } else {
                    "private package main"
                };
                format!("{root} {entry}, no incoming edge or reachable path")
            }
            Err(reason) => reason.to_string(),
        };
        rows.insert((proof.is_ok(), "files".into(), f.into(), 0, reason));
    }
    let mut detect = |kind: &str, file: &str, line: usize, detail: String| {
        rows.insert((false, kind.into(), file.into(), line, detail));
    };
    for (category, items) in data["modules"]["issues"].as_object().unwrap() {
        for item in items.as_array().unwrap() {
            let file = item["file"].as_str().unwrap();
            let line = item["byte"]
                .as_u64()
                .zip(g.ci_lines.get(file))
                .map_or(0, |(pos, lines)| {
                    1 + lines.partition_point(|n| *n < pos as usize)
                });
            detect(
                category,
                file,
                line,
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
            .next()
        {
            detect("cycles", f, 0, cycle.to_string());
        }
    }
    for (file, spec) in g.missing.difference(&g.git_ignored) {
        if used.contains(file) {
            detect(
                "unresolved",
                file,
                g.missing_lines
                    .get(&(file.clone(), spec.clone()))
                    .copied()
                    .unwrap_or_default(),
                spec.clone(),
            );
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
                detect(kind, file, 0, value.as_str().unwrap().into());
            }
        }
    }
    for kind in ["catalog", "catalogReferences"] {
        for item in data["catalogs"][kind].as_array().into_iter().flatten() {
            detect(
                kind,
                "pnpm-workspace.yaml",
                0,
                item.as_str().unwrap().into(),
            );
        }
    }
    if data["catalogs"].is_null() && g.files.contains("pnpm-workspace.yaml") {
        detect(
            "uncertain",
            "pnpm-workspace.yaml",
            0,
            "unsupported catalog syntax".into(),
        );
    }
    if vite && scope.is_ok() {
        rows = rows
            .into_iter()
            .map(|(high, kind, file, line, detail)| {
                if matches!(kind.as_str(), "types" | "exports")
                    && let Some(&at) = g.vite_leaves.get(&(file.clone(), detail.clone()))
                {
                    return (true, kind, file, at, detail);
                }
                (high, kind, file, line, detail)
            })
            .collect();
    }
    let bindings = g
        .locals
        .as_ref()
        .map(|info| info.findings(used))
        .unwrap_or_default();
    rows.extend(bindings.keys().cloned());
    let ignores = ignores::apply(g, &mut rows)?;
    // 他分類の除外も実際の一致数で見直せるよう、全件の照合後に絞る。
    if files_only {
        rows.retain(|(_, kind, ..)| matches!(kind.as_str(), "files" | "ignore"));
    }
    let errors = rows.len();
    let mut findings = Vec::new();
    if markdown {
        println!(
            "## unused-check{}\n\nErrors {errors} · Ignores {}\n",
            if files_only { " --files" } else { "" },
            ignores.len()
        );
    }
    for (index, key) in rows.into_iter().rev().enumerate() {
        let binding = bindings.get(&key);
        let (high, kind, file, line, detail) = key;
        let hints: Vec<_> = g
            .hints
            .iter()
            .filter(|h| {
                used.contains(&h.file)
                    && h.matches(&file)
                    && (kind == "files"
                        || h.kind == "module"
                            && matches!(
                                kind.as_str(),
                                "exports"
                                    | "types"
                                    | "enumMembers"
                                    | "namespaceMembers"
                                    | "nsExports"
                                    | "nsTypes"
                            ))
            })
            .collect();
        let confidence = if high && hints.is_empty() {
            "high"
        } else {
            "review"
        };
        if markdown {
            if index < 60 {
                let location = if line == 0 {
                    safe(&file)
                } else {
                    format!("{} L{line}", safe(&file))
                };
                println!(
                    "- **error** {kind} ({confidence}) `{location}` — `{}`",
                    safe(&detail)
                );
                if let Some(item) = binding {
                    println!(
                        "  - `{}` · `{}` · `{}`",
                        item["kind"].as_str().unwrap(),
                        item["scope"].as_str().unwrap(),
                        item["reason"].as_str().unwrap()
                    );
                }
                for h in hints.iter().take(3) {
                    println!(
                        "  - 参照の可能性 `{} L{}` ({})",
                        safe(&h.file),
                        h.line,
                        h.kind
                    );
                }
            }
        } else {
            let local = g.local_use.get(&(file.clone(), detail.clone()));
            findings.push(json!({"severity":"error","confidence":confidence,"category":kind,"file":file,"line":if line==0{None}else{Some(line)},"detail":detail}));
            if let Some(item) = binding {
                findings.last_mut().unwrap()["binding"] = (*item).clone();
            }
            if !hints.is_empty() {
                findings.last_mut().unwrap()["possibleReferences"] = json!(
                    hints
                        .iter()
                        .map(|h| json!({"file":h.file,"line":h.line,"kind":h.kind}))
                        .collect::<Vec<_>>()
                );
            }
            if let Some(lines) = local
                && matches!(kind.as_str(), "exports" | "types")
            {
                findings.last_mut().unwrap()["localUseLines"] = json!(lines);
                findings.last_mut().unwrap()["usedLocally"] = json!(true);
            }
        }
    }
    if markdown {
        if errors > 60 {
            println!("\n{} more findings in JSON.", errors - 60);
        }
        if !files_only && let Some(items) = data["cssDeferred"].as_array() {
            println!("\n### CSS 判定保留（エラー対象外）");
            for item in items.iter().take(20) {
                println!(
                    "- {} `{} L{}` — `{}`",
                    item["kind"].as_str().unwrap(),
                    safe(item["file"].as_str().unwrap()),
                    item["line"],
                    safe(item["name"].as_str().unwrap())
                );
                if let Some(src) = item["sources"].get(0) {
                    println!(
                        "  - 動的な参照の可能性 `{} L{}`",
                        safe(src["file"].as_str().unwrap()),
                        src["line"]
                    );
                } else if let Some(path) = item["incomplete"].get(0) {
                    println!("  - 調査範囲外の参照 `{}`", safe(path.as_str().unwrap()));
                }
            }
            if items.len() > 20 {
                println!("残りは JSON を参照してください。");
            }
        }
        println!("\n### 除外の見直し\n");
        for item in ignores.iter().take(40) {
            let state = if item["review"] == true {
                "recheck"
            } else {
                "active"
            };
            println!(
                "- {state} `{} L{}` `{} {}` — `{}`",
                safe(item["file"].as_str().unwrap()),
                item["line"],
                format_args!(
                    "{}{}{}",
                    item["category"].as_str().unwrap(),
                    item["at"]
                        .as_u64()
                        .map_or(String::new(), |n| format!(":{n}")),
                    item["name"]
                        .as_str()
                        .map_or(String::new(), |s| format!("={}", safe(s)))
                ),
                safe(item["target"].as_str().unwrap()),
                safe(item["reason"].as_str().unwrap())
            );
        }
        if ignores.len() > 40 {
            println!("See JSON for the complete list.");
        }
    } else {
        if let Some(mode) = mode {
            return fix::automatic(g, used, data, &findings, &ignores, mode);
        }
        let mut report = json!({"schemaVersion":2,"errors":errors,"findings":findings,"ignores":ignores,"possibleOutputs":data["possibleOutputs"]});
        let evidence:Vec<_>=g.references.iter().filter(|(file,..)|used.contains(file))
          .map(|(file,line,kind,detail)|json!({"file":file,"line":line,"kind":kind,"detail":detail})).collect();
        if !evidence.is_empty() {
            report["referenceEvidence"] = json!(evidence);
        }
        if let Some(ignored) = data.get("gitIgnoredImports") {
            report["gitIgnoredImports"] = ignored.clone();
        }
        if !files_only && let Some(deferred) = data.get("cssDeferred") {
            report["cssDeferred"] = deferred.clone();
        }
        if files_only {
            report["scope"] = json!("files");
        }
        println!("{report}");
    }
    Ok(errors > 0)
}

fn safe(text: &str) -> String {
    let mut out = String::new();
    for b in text.chars() {
        if out.len() >= 180 {
            out.push_str("...");
            break;
        }
        if b.is_ascii_alphanumeric() || " _-./".contains(b) || b.is_alphanumeric() {
            out.push(b);
        } else {
            out.push('?');
        }
    }
    out
}
