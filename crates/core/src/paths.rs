use std::fmt;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub enum PathError {
    Empty,
    Absolute,
    Escapes,
    Forbidden(&'static str),
    Io(String),
}

impl fmt::Display for PathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(f, "path is empty"),
            Self::Absolute => write!(f, "path must be relative to the workspace"),
            Self::Escapes => write!(f, "path leaves the workspace"),
            Self::Forbidden(why) => write!(f, "path is not allowed: {why}"),
            Self::Io(message) => write!(f, "{message}"),
        }
    }
}

/// The directory an agent session is confined to.
#[derive(Clone)]
pub struct Workspace {
    root: PathBuf,
    /// Extra directories the person linked to this workspace (ADR 0091),
    /// each canonicalized once. A path may name them only by absolute path;
    /// they never change what a relative path means.
    extra: Vec<PathBuf>,
    /// The one path outside the workspace an agent may name: the person's own
    /// memory file, resolved once so links and case cannot smuggle another file in.
    memory: Option<PathBuf>,
}

impl Workspace {
    pub fn open(root: &Path) -> Result<Self, PathError> {
        let root = root
            .canonicalize()
            .map_err(|error| PathError::Io(format!("cannot open workspace: {error}")))?;
        if !root.is_dir() {
            return Err(PathError::Io("workspace is not a directory".into()));
        }
        Ok(Self {
            root,
            extra: Vec::new(),
            memory: None,
        })
    }

    /// Registers extra directories the file tools may also reach by absolute
    /// path (ADR 0091). Each must exist and be a directory; the primary root
    /// itself and duplicates are ignored.
    pub fn with_extra(mut self, dirs: &[PathBuf]) -> Result<Self, PathError> {
        for dir in dirs {
            let real = dir
                .canonicalize()
                .map_err(|error| PathError::Io(format!("cannot open linked directory: {error}")))?;
            if !real.is_dir() {
                return Err(PathError::Io(
                    "a linked directory is not a directory".into(),
                ));
            }
            if real == self.root || self.extra.contains(&real) {
                continue;
            }
            self.extra.push(real);
        }
        Ok(self)
    }

    /// Names the person's memory file the agent may read and write by absolute path.
    pub fn with_memory(mut self, memory: Option<&Path>) -> Self {
        self.memory = memory
            .and_then(|path| real_path(Path::new(""), path).ok())
            .or_else(|| memory.map(Path::to_path_buf));
        self
    }

    /// The directories linked beside the root, canonical, in the order given.
    pub fn extra(&self) -> &[PathBuf] {
        &self.extra
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Every directory the file tools may reach: the primary root first.
    pub(crate) fn roots(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.root).chain(self.extra.iter())
    }

    /// The registered root an absolute path belongs to; the primary root when none matches.
    /// `canonicalize` marks Windows paths `\\?\…` while walkers hand back the
    /// plain spelling of the same file, so membership compares without it.
    pub fn owning(&self, absolute: &Path) -> &Path {
        let plain = without_verbatim(absolute);
        self.roots()
            .find(|root| plain.starts_with(without_verbatim(root)))
            .unwrap_or(&self.root)
    }

    /// Turns a path supplied by the model into an absolute path that is
    /// guaranteed to be inside the workspace — or, by absolute path only, a
    /// linked directory — following symlinks (ADR 0091).
    pub fn resolve(&self, raw: &str) -> Result<PathBuf, PathError> {
        if raw.trim().is_empty() {
            return Err(PathError::Empty);
        }
        if raw.contains('\0') {
            return Err(PathError::Forbidden("contains a NUL byte"));
        }
        // The one absolute path accepted unconditionally: the person's own
        // memory file. Anything else outside a registered root stays refused.
        if let Some(memory) = &self.memory {
            if real_path(Path::new(""), Path::new(raw))
                .map(|real| real == *memory)
                .unwrap_or(false)
            {
                return Ok(memory.clone());
            }
        }

        let absolute = Path::new(raw).is_absolute();
        // A relative path never needs a colon. On Windows it would select a
        // drive or an alternate data stream; it is refused everywhere so the
        // rules do not depend on the platform.
        if !absolute && raw.contains(':') {
            return Err(PathError::Forbidden("contains a colon"));
        }

        let mut clean = PathBuf::new();
        for component in Path::new(raw).components() {
            match component {
                Component::Normal(part) => {
                    check_component(&part.to_string_lossy())?;
                    clean.push(part);
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    if !clean.pop() {
                        return Err(PathError::Escapes);
                    }
                }
                Component::RootDir | Component::Prefix(_) => {
                    if !absolute {
                        return Err(PathError::Absolute);
                    }
                    clean.push(component.as_os_str());
                }
            }
        }

        // The lexical check above does not see symlinks. Every component is
        // looked at without following it; a link is replaced by what it
        // points to, and that is walked the same way, so a link whose target
        // does not exist yet ("dangling") is resolved too instead of being
        // taken for a new file. The final, fully resolved path must still be
        // inside a registered root.
        let base: &Path = if absolute { Path::new("") } else { &self.root };
        let real = real_path(base, &clean)?;
        if !self.roots().any(|root| real.starts_with(root)) {
            return Err(PathError::Escapes);
        }
        Ok(real)
    }

    /// Whether `raw` reaches its file through a symbolic link (or, on
    /// Windows, a junction) inside the workspace. Such a change is shown to
    /// the person with its real target, as a link can point at a file the
    /// name does not suggest.
    pub fn through_link(&self, raw: &str) -> bool {
        let Ok(real) = self.resolve(raw) else {
            return false;
        };
        let mut lexical = if Path::new(raw).is_absolute() {
            PathBuf::new()
        } else {
            self.root.clone()
        };
        for component in Path::new(raw).components() {
            match component {
                Component::Normal(part) => lexical.push(part),
                Component::ParentDir => {
                    lexical.pop();
                }
                Component::RootDir | Component::Prefix(_) => {
                    lexical.push(component.as_os_str());
                }
                _ => {}
            }
        }
        comparable(&lexical) != comparable(&real)
    }

    /// Pins the registered root `absolute` belongs to and yields the path of
    /// `absolute` inside it, for a write confined beneath the pin
    /// (crates/core/src/securefs.rs): every component then resolves inside the
    /// pinned tree at use time, so a directory swapped for a link after
    /// `resolve` checked the path cannot send the write elsewhere. `None` for
    /// the one file outside every root — the memory file — whose write keeps
    /// the path-based form.
    pub(crate) fn beneath(&self, absolute: &Path) -> Option<(cap_std::fs::Dir, PathBuf)> {
        let plain = without_verbatim(absolute);
        for root in self.roots() {
            let root_plain = without_verbatim(root);
            if plain.starts_with(root_plain) {
                let relative = plain.strip_prefix(root_plain).ok()?;
                if relative.as_os_str().is_empty() {
                    return None;
                }
                let pinned = crate::securefs::pin(root).ok()?;
                return Some((pinned, relative.to_path_buf()));
            }
        }
        None
    }

    /// Root-relative form with forward slashes, for policy checks and audit.
    /// A path in a linked directory is named by its normalized absolute path
    /// (ADR 0091): the words the person sees are the same absolute path the
    /// agent may send again, and basename-shaped rules like `.env` still
    /// match while a project-relative rule like `src/**` does not reach into
    /// somebody else's tree.
    pub fn relative(&self, absolute: &Path) -> String {
        let plain = without_verbatim(absolute);
        if plain.starts_with(without_verbatim(&self.root)) {
            return plain
                .strip_prefix(without_verbatim(&self.root))
                .unwrap_or(plain)
                .components()
                .map(|component| component.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
        }
        plain.to_string_lossy().replace('\\', "/")
    }

    /// The path relative to whichever registered root contains it, for hidden
    /// and protected checks: `inside` of `D:\other\.env` under linked root
    /// `D:\other` is `.env`, so the hidden set applies by shape (ADR 0091).
    pub fn inside(&self, absolute: &Path) -> String {
        let plain = without_verbatim(absolute);
        plain
            .strip_prefix(without_verbatim(self.owning(absolute)))
            .unwrap_or(plain)
            .components()
            .map(|component| component.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/")
    }
}

/// `canonicalize` spells a Windows path `\\?\C:\…`; walkers and callers may
/// hand back `C:\…` for the same file. Prefix tests normalize both sides here.
pub(crate) fn without_verbatim(path: &Path) -> &Path {
    path.to_str()
        .and_then(|spelled| spelled.strip_prefix("\\\\?\\"))
        .map(Path::new)
        .unwrap_or(path)
}

/// Two path spellings of the same place, for the "went through a link" check:
/// `canonicalize` prefixes `\\?\` and picks separators one way, the words the
/// model sent pick another. Compare what is left after both are normalized.
fn comparable(path: &Path) -> String {
    path.to_string_lossy()
        .trim_start_matches("\\\\?\\")
        .replace('\\', "/")
        .to_lowercase()
}

/// Rejects names that Windows silently rewrites, which would let a path slip
/// past name-based rules: `.env.` and `.env ` both open `.env`, and device
/// names such as `NUL` or `COM1` are not files at all.
fn check_component(name: &str) -> Result<(), PathError> {
    if name.ends_with('.') || name.ends_with(' ') {
        return Err(PathError::Forbidden("name ends with a dot or space"));
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.ends_with(|last: char| last.is_ascii_digit()));
    if device {
        return Err(PathError::Forbidden("reserved device name"));
    }
    Ok(())
}

/// How many links one path may pass through, as on Linux (`MAXSYMLINKS`).
const MAX_LINKS: usize = 40;

/// Resolves `relative` under the canonical `root` the way the operating
/// system would when opening it, except that a missing tail is allowed: the
/// result is where a write would land. Links are read with `read_link`
/// rather than followed, so a dangling link resolves to its target.
fn real_path(root: &Path, relative: &Path) -> Result<PathBuf, PathError> {
    let io = |error: std::io::Error| PathError::Io(error.to_string());
    let mut current = root.to_path_buf();
    // Components still to walk, front first.
    let mut pending: Vec<std::ffi::OsString> = relative
        .components()
        .rev()
        .map(|component| component.as_os_str().to_os_string())
        .collect();
    let mut links = 0;
    // Once a component is missing, nothing below it exists either.
    let mut missing = false;
    while let Some(part) = pending.pop() {
        let mut parts = Path::new(&part).components();
        let component = match (parts.next(), parts.next()) {
            (Some(component), None) => component,
            _ => return Err(PathError::Io("unexpected path component".into())),
        };
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                current.pop();
            }
            Component::Prefix(_) | Component::RootDir => {
                // Only an absolute link target gets here; it starts over.
                if matches!(component, Component::Prefix(_)) {
                    current = PathBuf::from(component.as_os_str());
                } else {
                    current.push(component.as_os_str());
                }
            }
            Component::Normal(name) => {
                let next = current.join(name);
                if missing {
                    current = next;
                    continue;
                }
                match std::fs::symlink_metadata(&next) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        missing = true;
                        current = next;
                    }
                    Err(error) => return Err(io(error)),
                    Ok(meta) if meta.file_type().is_symlink() => {
                        links += 1;
                        if links > MAX_LINKS {
                            return Err(PathError::Forbidden("too many levels of symbolic links"));
                        }
                        let target = std::fs::read_link(&next).map_err(io)?;
                        // A relative target is relative to the link's directory,
                        // which is `current`; an absolute one resets it above.
                        pending.extend(
                            target
                                .components()
                                .rev()
                                .map(|component| component.as_os_str().to_os_string()),
                        );
                    }
                    // A real directory or file: its canonical form fixes case
                    // on case-insensitive file systems and the long-path prefix.
                    Ok(_) => current = next.canonicalize().map_err(io)?,
                }
            }
        }
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn workspace() -> (TempDir, Workspace) {
        let dir = TempDir::new("paths");
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/a.txt"), "a").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        (dir, workspace)
    }

    #[test]
    fn resolves_existing_and_new_paths_inside_the_workspace() {
        let (_dir, ws) = workspace();
        assert_eq!(ws.relative(&ws.resolve("src/a.txt").unwrap()), "src/a.txt");
        assert_eq!(
            ws.relative(&ws.resolve("./src/../new/b.txt").unwrap()),
            "new/b.txt"
        );
        assert_eq!(ws.resolve(".").unwrap(), ws.root());
    }

    #[test]
    fn refuses_paths_that_leave_the_workspace() {
        let (_dir, ws) = workspace();
        assert_eq!(ws.resolve("../outside.txt"), Err(PathError::Escapes));
        assert_eq!(ws.resolve("src/../../outside.txt"), Err(PathError::Escapes));
        assert!(matches!(
            ws.resolve("/etc/passwd"),
            Err(PathError::Absolute | PathError::Escapes)
        ));
        assert_eq!(ws.resolve(""), Err(PathError::Empty));
    }

    #[test]
    fn linked_directories_are_named_by_absolute_path_only() {
        let (_dir, ws) = workspace();
        let linked = TempDir::new("linked");
        std::fs::create_dir_all(linked.path().join("lib")).unwrap();
        std::fs::write(linked.path().join("lib/b.txt"), "b").unwrap();
        let linked_root = linked.path().canonicalize().unwrap();
        let ws = ws.with_extra(&[linked.path().to_path_buf()]).unwrap();

        // An absolute path inside the linked directory resolves there.
        let named = linked
            .path()
            .join("lib/b.txt")
            .to_string_lossy()
            .into_owned();
        assert_eq!(ws.resolve(&named).unwrap(), linked_root.join("lib/b.txt"));
        // And is described by its absolute form so the agent can send it again.
        let shown = ws.relative(&linked_root.join("lib/b.txt"));
        assert!(shown.ends_with("lib/b.txt"), "{shown}");
        assert!(shown.contains('/'), "{shown}");
        // `inside` names it relative to its own root for shape-based checks.
        assert_eq!(ws.inside(&linked_root.join("lib/b.txt")), "lib/b.txt");
        // Relative paths still mean the primary workspace only.
        assert_eq!(
            ws.resolve("lib/b.txt").unwrap(),
            ws.root().join("lib/b.txt")
        );
        // An absolute path outside every registered root is still refused.
        let outside = TempDir::new("elsewhere");
        std::fs::write(outside.path().join("x.txt"), "x").unwrap();
        let named = outside.path().join("x.txt").to_string_lossy().into_owned();
        assert!(
            matches!(ws.resolve(&named), Err(PathError::Escapes)),
            "{named}"
        );
        // As is an absolute path that escapes a linked root through `..`.
        let escaped = format!(
            "{}/../gone.txt",
            linked.path().to_string_lossy().replace('\\', "/")
        );
        assert!(ws.resolve(&escaped).is_err(), "{escaped}");
    }

    #[test]
    fn refuses_windows_path_tricks_on_every_platform() {
        let (_dir, ws) = workspace();
        // An absolute path is resolved, then refused for living outside every root.
        assert!(ws.resolve("C:/Windows/win.ini").is_err());
        for raw in ["src/a.txt:stream", "c:secret"] {
            assert!(
                matches!(ws.resolve(raw), Err(PathError::Forbidden(_))),
                "{raw}"
            );
        }
        for raw in [".env.", ".env ", "NUL", "com1.txt", "src/aux"] {
            assert!(
                matches!(ws.resolve(raw), Err(PathError::Forbidden(_))),
                "{raw}"
            );
        }
        assert!(ws.resolve("src/console.txt").is_ok());
        assert!(ws.resolve("command.rs").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_that_point_outside() {
        let (dir, ws) = workspace();
        let outside = TempDir::new("outside");
        std::fs::write(outside.path().join("secret.txt"), "s").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        assert_eq!(ws.resolve("link/secret.txt"), Err(PathError::Escapes));
        assert_eq!(ws.resolve("link/new.txt"), Err(PathError::Escapes));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_dangling_links_that_point_outside() {
        use std::os::unix::fs::symlink;
        let (dir, ws) = workspace();
        let outside = TempDir::new("outside");
        // The target does not exist yet: a write would create it outside.
        symlink(
            outside.path().join("pwned.txt"),
            dir.path().join("notes.txt"),
        )
        .unwrap();
        assert_eq!(ws.resolve("notes.txt"), Err(PathError::Escapes));
        // The same through a relative target.
        let up = "../".repeat(dir.path().components().count());
        let relative = format!("{up}{}", outside.path().join("rel.txt").display());
        symlink(&relative, dir.path().join("rel.txt")).unwrap();
        assert_eq!(ws.resolve("rel.txt"), Err(PathError::Escapes));
        // A dangling directory link, written below.
        symlink(outside.path().join("nodir"), dir.path().join("dirlink")).unwrap();
        assert_eq!(ws.resolve("dirlink/new.txt"), Err(PathError::Escapes));
        // A link in the middle of the path.
        assert_eq!(ws.resolve("src/../notes.txt"), Err(PathError::Escapes));
    }

    #[cfg(unix)]
    #[test]
    fn follows_link_chains_and_refuses_the_ones_that_end_outside() {
        use std::os::unix::fs::symlink;
        let (dir, ws) = workspace();
        let outside = TempDir::new("outside");
        // a -> b -> outside/missing.txt
        symlink(outside.path().join("missing.txt"), dir.path().join("b")).unwrap();
        symlink("b", dir.path().join("a")).unwrap();
        assert_eq!(ws.resolve("a"), Err(PathError::Escapes));
        // c -> src/d -> ../src/a.txt stays inside and lands on the real file.
        symlink("../src/a.txt", dir.path().join("src/d")).unwrap();
        symlink("src/d", dir.path().join("c")).unwrap();
        assert_eq!(ws.relative(&ws.resolve("c").unwrap()), "src/a.txt");
        assert!(ws.through_link("c"));
        assert!(!ws.through_link("src/a.txt"));
        // A dangling link to a new file inside the workspace is fine.
        symlink("src/fresh.txt", dir.path().join("fresh")).unwrap();
        assert_eq!(ws.relative(&ws.resolve("fresh").unwrap()), "src/fresh.txt");
        // A loop is refused instead of spinning.
        symlink("loop2", dir.path().join("loop1")).unwrap();
        symlink("loop1", dir.path().join("loop2")).unwrap();
        assert!(matches!(ws.resolve("loop1"), Err(PathError::Forbidden(_))));
        // A link that leaves and comes back in still lands inside.
        let back = format!(
            "{}/{}{}/src/a.txt",
            outside.path().display(),
            "../".repeat(outside.path().components().count()),
            dir.path().display().to_string().trim_start_matches('/')
        );
        symlink(&back, dir.path().join("roundtrip")).unwrap();
        assert_eq!(ws.relative(&ws.resolve("roundtrip").unwrap()), "src/a.txt");
    }
}
