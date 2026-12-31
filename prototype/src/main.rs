use oxc_allocator::Allocator;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;
use std::{
    collections::{BTreeSet, HashSet},
    env,
    error::Error,
    fs,
    process::{Command, ExitCode},
};

const EXT: [&str; 8] = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

fn resolve(files: &HashSet<String>, from: &str, spec: &str) -> Option<String> {
    if !(spec.starts_with("./") || spec.starts_with("../")) {
        return None;
    }
    let mut segments: Vec<_> = from.split('/').collect();
    segments.pop();
    for part in spec.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            name => segments.push(name),
        }
    }
    let base = segments.join("/");
    if files.contains(&base) {
        return Some(base);
    }
    for prefix in ["", "/index"] {
        for ext in EXT {
            let candidate = format!("{base}{prefix}{ext}");
            if files.contains(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn run() -> Result<bool, Box<dyn Error>> {
    let output = Command::new("git")
        .args(["ls-files", "-z", "--", "src/"])
        .output()?;
    if !output.status.success() {
        return Err("git ls-files failed".into());
    }
    let files: HashSet<_> = String::from_utf8(output.stdout)?
        .split('\0')
        .filter(|f| EXT.iter().any(|ext| f.ends_with(ext)))
        .map(String::from)
        .collect();
    let mut todo: Vec<String> = env::args().skip(1).collect();
    if todo.is_empty() || todo.iter().any(|entry| !files.contains(entry)) {
        return Err("expected tracked src/ entry paths".into());
    }
    let root = env::current_dir()?.canonicalize()?;
    let mut visited = HashSet::new();
    let mut edges = BTreeSet::new();
    while let Some(file) = todo.pop() {
        if !visited.insert(file.clone()) {
            continue;
        }
        let path = root.join(&file);
        if path.canonicalize()? != path || !path.is_file() {
            return Err("unsafe source path".into());
        }
        let source = fs::read_to_string(&path)?;
        let allocator = Allocator::default();
        let parsed = Parser::new(&allocator, &source, SourceType::from_path(&path)?)
            .with_options(ParseOptions {
                build_module_record: true,
                ..Default::default()
            })
            .parse();
        if !parsed.diagnostics.is_empty() || parsed.fatal_error {
            return Err(format!("parse failed: {file}").into());
        }
        for spec in parsed
            .module_record
            .ok_or("missing module record")?
            .requested_modules
            .keys()
        {
            if let Some(target) = resolve(&files, &file, spec.as_str()) {
                if edges.insert((file.clone(), target.clone())) {
                    todo.push(target)
                }
            }
        }
    }
    let unused: BTreeSet<_> = files.difference(&visited).collect();
    println!("{}", serde_json::json!({"edges":edges,"unused":unused}));
    Ok(!unused.is_empty())
}
fn main() -> ExitCode {
    match run() {
        Ok(has_unused) => ExitCode::from(has_unused as u8),
        Err(e) => {
            eprintln!("{e}");
            ExitCode::from(2)
        }
    }
}
