// 公開先が既定または無効な Vite 専用。公開ディレクトリとソース側の資材を区別する。
use super::*;
use std::io::Read;

pub(in crate::project) fn asset(path: &str) -> bool {
    path.strip_prefix("src/assets/")
        .and_then(|p| p.rsplit_once('.'))
        .is_some_and(|(stem, ext)| {
            matches!(ext, "png" | "css" | "svg" | "webp")
                && !stem.is_empty()
                && stem
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        })
}

pub(super) fn profile(files: &HashSet<String>) -> bool {
    files.contains("index.html")
        && !typed::profile(files)
        && !workflow::profile(files)
        && files.iter().any(|p| asset(p))
}

pub(super) fn allowed(path: &str) -> bool {
    asset(path)
        || ci::vite::disabled_public(path)
        || matches!(path, "public/favicon.ico" | "public/apple-touch-icon.png")
}

pub(super) fn run(
    g: &Graph,
    used: &BTreeSet<&String>,
    findings: &[Value],
    ignores: &[Value],
    apply: bool,
) -> Result<bool> {
    let entry = vite_entry(g)?;
    let pkg = &g.manifests["package.json"];
    if pkg["private"] != true
        || pkg["type"] != "module"
        || !used.iter().any(|p| p.as_str() == entry)
        || !ignores.is_empty()
        || !g.directives.is_empty()
        || !g.ignored.is_empty()
        || !g.warnings.is_empty()
        || !g.missing.is_empty()
        || !g.hints.is_empty()
        || !g.diagnostics.is_empty()
        || !g.writes.is_empty()
        || !g.untracked_reads.is_empty()
        || g.imports
            .iter()
            .any(|(file, name)| name != "vite" || !ci::vite::disabled_public(file))
        || g.files
            .iter()
            .any(|f| source(f) && !g.vite_simple.contains(f))
    {
        return Err("incomplete Vite asset evidence".into());
    }
    let mut remaining = g.files.clone();
    let mut changes = vec![];
    let mut pinned = vec![];
    // 混在する診断を一部だけ消さず、全候補を照合してから変更する。
    for row in findings {
        let file = row["file"].as_str().ok_or("missing path")?;
        if row["category"] != "files"
            || row["confidence"] != "high"
            || !asset(file)
            || !ordinary_name(file)
            || file.to_ascii_lowercase().contains("apple-touch-icon")
            || g.roots.contains_key(file)
            || used.iter().any(|p| p.as_str() == file)
            || g.edges
                .iter()
                .any(|(from, to, _)| from == file || to == file)
            || !remaining.remove(file)
        {
            return Err("not an isolated private asset".into());
        }
        let mut original = pin(file)?;
        let mut bytes = Vec::new();
        original.read_to_end(&mut bytes)?;
        if file.ends_with(".png") && !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            || file.ends_with(".webp")
                && !(bytes.starts_with(b"RIFF")
                    && matches!(
                        bytes.get(8..16),
                        Some(b"WEBPVP8 " | b"WEBPVP8L" | b"WEBPVP8X")
                    )
                    && u32::from_le_bytes(bytes[4..8].try_into()?) as usize == bytes.len() - 8)
        {
            return Err("unknown image format".into());
        }
        pinned.push((file, bytes, original));
        changes.push(json!({"file":file,"action":"delete","reason":row["detail"]}));
    }
    if remaining.len() != used.len() {
        return Err("incomplete asset graph".into());
    }
    let apply = apply && !changes.is_empty();
    if !changes.is_empty() {
        super::super::analyze(
            remaining.clone(),
            &["--ci".into()],
            Some(Mode::Verify(vec![])),
        )?;
    }
    if apply {
        if !clean(&g.files)? {
            return Err("inputs changed".into());
        }
        for (path, bytes, original) in pinned {
            remove_checked(path, &bytes, original)?;
        }
        super::super::analyze(remaining, &["--ci".into()], Some(Mode::Verify(vec![])))?;
    }
    println!("{}", json!({"applied":apply,"changes":changes}));
    Ok(false)
}
