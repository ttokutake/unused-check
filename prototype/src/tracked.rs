// Resolve only against the Git index. Do not let Oxc search the host's
// node_modules, parent package.json files or TypeScript configurations.
use super::EXT;
use oxc_resolver::{FileMetadata, FileSystem, ResolveError, ResolveOptions, ResolverGeneric};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub struct Index {
    files: HashSet<PathBuf>,
    manifests: HashMap<PathBuf, String>,
    directories: HashSet<PathBuf>,
}
fn missing<T>() -> io::Result<T> {
    Err(io::ErrorKind::NotFound.into())
}
impl FileSystem for Index {
    fn new() -> Self {
        Self::default()
    }
    fn read(&self, p: &Path) -> io::Result<Vec<u8>> {
        self.read_to_string(p).map(String::into_bytes)
    }
    fn read_to_string(&self, p: &Path) -> io::Result<String> {
        self.manifests.get(p).cloned().map_or_else(missing, Ok)
    }
    fn metadata(&self, p: &Path) -> io::Result<FileMetadata> {
        let file = self.files.contains(p);
        let dir = self.directories.contains(p);
        if file || dir {
            Ok(FileMetadata::new(file, dir, false))
        } else {
            missing()
        }
    }
    fn symlink_metadata(&self, p: &Path) -> io::Result<FileMetadata> {
        self.metadata(p)
    }
    fn read_link(&self, p: &Path) -> Result<PathBuf, ResolveError> {
        Err(ResolveError::PathNotSupported(p.into()))
    }
    fn canonicalize(&self, p: &Path) -> io::Result<PathBuf> {
        self.metadata(p).map(|_| p.into())
    }
}
pub struct Resolver {
    root: PathBuf,
    inner: ResolverGeneric<Index>,
    require: ResolverGeneric<Index>,
    types: ResolverGeneric<Index>,
}
impl Resolver {
    pub fn new(files: &HashSet<String>) -> Self {
        Self::with_manifests(files, HashMap::new(), &[])
    }
    pub fn with_manifests(
        files: &HashSet<String>,
        manifests: HashMap<String, String>,
        custom: &[&str],
    ) -> Self {
        let root = if cfg!(windows) {
            PathBuf::from(r"C:\project")
        } else {
            PathBuf::from("/project")
        };
        let mut index = Index {
            manifests: manifests
                .into_iter()
                .map(|(p, v)| (root.join(p), v))
                .collect(),
            ..Default::default()
        };
        for f in files {
            let p = root.join(f);
            index
                .directories
                .extend(p.ancestors().skip(1).map(Path::to_owned));
            index.files.insert(p);
        }
        let options = ResolveOptions {
            extensions: EXT.into_iter().map(String::from).collect(),
            symlinks: false,
            node_path: false,
            modules: vec![],
            ..Default::default()
        };
        let inner = ResolverGeneric::new_with_file_system(
            index,
            options
                .clone()
                .with_condition_names(&[&["import"][..], custom].concat()),
        );
        let require = inner.clone_with_options(
            options
                .clone()
                .with_condition_names(&[&["require"][..], custom].concat()),
        );
        let types = inner.clone_with_options(
            options.with_condition_names(&[&["types", "import"][..], custom].concat()),
        );
        Self {
            root,
            inner,
            require,
            types,
        }
    }
    pub fn resolve(&self, from: &str, spec: &str) -> Option<String> {
        if !spec.starts_with("./") && !spec.starts_with("../") {
            return None;
        }
        self.request(from, spec, "import")
    }
    // Resolve package self-references from the selected workspace's own manifest.
    pub fn request(&self, from: &str, spec: &str, mode: &str) -> Option<String> {
        let resolver = match mode {
            "types" => &self.types,
            "require" => &self.require,
            _ => &self.inner,
        };
        let target = resolver
            .resolve(self.root.join(from).parent()?, spec)
            .ok()?;
        Some(
            target
                .path()
                .strip_prefix(&self.root)
                .ok()?
                .to_str()?
                .replace('\\', "/"),
        )
    }
}
