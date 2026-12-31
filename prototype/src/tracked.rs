// Resolve only against the Git index. Do not let Oxc search the host's
// node_modules, parent package.json files or TypeScript configurations.
use super::EXT;
use oxc_resolver::{FileMetadata, FileSystem, ResolveError, ResolveOptions, ResolverGeneric};
use std::{
    collections::HashSet,
    io,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub struct Index {
    files: HashSet<PathBuf>,
    directories: HashSet<PathBuf>,
}
fn missing<T>() -> io::Result<T> {
    Err(io::ErrorKind::NotFound.into())
}
impl FileSystem for Index {
    fn new() -> Self {
        Self::default()
    }
    fn read(&self, _: &Path) -> io::Result<Vec<u8>> {
        missing()
    }
    fn read_to_string(&self, _: &Path) -> io::Result<String> {
        missing()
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
}
impl Resolver {
    pub fn new(files: &HashSet<String>) -> Self {
        let root = if cfg!(windows) {
            PathBuf::from(r"C:\project")
        } else {
            PathBuf::from("/project")
        };
        let mut index = Index::default();
        for f in files {
            let p = root.join(f);
            index
                .directories
                .extend(p.ancestors().skip(1).map(Path::to_owned));
            index.files.insert(p);
        }
        let inner = ResolverGeneric::new_with_file_system(
            index,
            ResolveOptions {
                extensions: EXT.into_iter().map(String::from).collect(),
                symlinks: false,
                ..Default::default()
            },
        );
        Self { root, inner }
    }
    pub fn resolve(&self, from: &str, spec: &str) -> Option<String> {
        if !spec.starts_with("./") && !spec.starts_with("../") {
            return None;
        }
        let target = self
            .inner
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
