#![forbid(unsafe_code)]
mod finite;
mod modules;
mod project;
mod tracked;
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

fn run() -> Result<bool, Box<dyn Error>> {
    let mut todo: Vec<String> = env::args().skip(1).collect();
    if todo.first().is_some_and(|a| a == "--files") {
        todo.insert(0, "--project".into());
    }
    let project = todo.first().is_some_and(|a| a == "--project");
    let output = Command::new("git")
        .args(["ls-files", "-z", "--", if project { "." } else { "src/" }])
        .output()?;
    if !output.status.success() {
        return Err("git ls-files failed".into());
    }
    let files: HashSet<_> = String::from_utf8(output.stdout)?
        .split('\0')
        .filter(|f| !f.is_empty() && (project || EXT.iter().any(|ext| f.ends_with(ext))))
        .map(String::from)
        .collect();
    if project {
        return project::run(files, &todo[1..]);
    }
    if todo.is_empty() || todo.iter().any(|entry| !files.contains(entry)) {
        return Err("expected tracked src/ entry paths".into());
    }
    let root = env::current_dir()?.canonicalize()?;
    let resolver = tracked::Resolver::new(&files);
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
            if let Some(target) = resolver.resolve(&file, spec.as_str())
                && edges.insert((file.clone(), target.clone()))
            {
                todo.push(target)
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
            eprintln!("unused-check failed: {}", e.to_string().escape_default());
            ExitCode::from(2)
        }
    }
}
