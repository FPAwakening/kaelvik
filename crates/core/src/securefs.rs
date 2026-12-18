#![allow(unsafe_code)]

//! File writes and deletes beneath a capability-pinned workspace root.
//!
//! The workspace's own resolution is a check-then-use race: a command running
//! in parallel can swap a directory component for a link after the check, and
//! a path-based write then lands outside the workspace. Here every operation
//! goes through a pinned directory handle — on Linux the kernel resolves each
//! component beneath it, elsewhere the resolution is component-by-component
//! with links contained — so the swap either fails the write or keeps it
//! inside the tree. The write itself keeps the same atomic shape as before:
//! a temporary file beside the target, flushed, then renamed over it.

use std::io::Write as _;
use std::path::Path;

use cap_std::fs::Dir;

/// Marks the temporary files a write puts beside its target.
pub(crate) const TEMP_MARK: &str = ".kaelvik-";
/// A temporary file this old was left by a write that was killed; the next write of the same file removes it.
pub(crate) const STALE_TEMP: std::time::Duration = std::time::Duration::from_secs(600);

/// The target's parent directory, pinned open, and the file's own name inside
/// it. Everything else in a write or delete is relative to this directory, so
/// no path resolution below the root happens at use time at all.
fn pinned_parent(root: &Dir, rel: &Path) -> Result<(Dir, std::ffi::OsString), String> {
    let name = rel
        .file_name()
        .ok_or("the path names no file")?
        .to_os_string();
    let parent = match rel.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    let dir = root
        .open_dir(parent)
        .map_err(|error| format!("the directory cannot be opened: {error}"))?;
    Ok((dir, name))
}

/// Reads the target's metadata without following a final link, beneath the root.
fn metadata_of(root: &Dir, rel: &Path) -> Result<Option<cap_std::fs::Metadata>, String> {
    match root.symlink_metadata(rel) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(unix)]
fn hard_linked(meta: &cap_std::fs::Metadata) -> bool {
    use cap_std::fs::MetadataExt;
    meta.nlink() > 1
}

#[cfg(not(unix))]
fn hard_linked(_meta: &cap_std::fs::Metadata) -> bool {
    false
}

/// Whether the current user may change the file's contents.
#[cfg(unix)]
fn writable(dir: &Dir, name: &Path, _meta: &cap_std::fs::Metadata) -> bool {
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true);
    dir.open_with(name, &options).is_ok()
}

#[cfg(not(unix))]
fn writable(_dir: &Dir, _name: &Path, meta: &cap_std::fs::Metadata) -> bool {
    !meta.permissions().readonly()
}

/// The temporary file's name: hidden, beside the target, unique, and
/// recognisable as ours so a leftover one can be cleaned up.
pub(crate) fn temporary_name(name: &std::ffi::OsStr, nonce: &str) -> String {
    let short: String = name.to_string_lossy().chars().take(100).collect();
    format!(".{short}{TEMP_MARK}{nonce}.tmp")
}

/// Removes temporary files of `name` that a killed write left behind long ago.
fn sweep_stale(dir: &Dir, name: &std::ffi::OsStr) {
    let short: String = name.to_string_lossy().chars().take(100).collect();
    let prefix = format!(".{short}{TEMP_MARK}");
    let Ok(entries) = dir.entries() else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if !(file_name.starts_with(&prefix) && file_name.ends_with(".tmp")) {
            continue;
        }
        let old = entry
            .metadata()
            .ok()
            .filter(|meta| meta.is_file())
            .and_then(|meta| meta.modified().ok())
            .and_then(|modified| {
                cap_std::time::SystemTime::from_std(std::time::SystemTime::now())
                    .duration_since(modified)
                    .ok()
            })
            .is_some_and(|age| age >= STALE_TEMP);
        if old {
            let _ = dir.remove_file(entry.file_name());
        }
    }
}

fn create_temporary(
    dir: &Dir,
    name: &std::ffi::OsStr,
    private: bool,
) -> Result<(String, cap_std::fs::File), String> {
    for _ in 0..8 {
        let mut nonce = [0u8; 6];
        getrandom::fill(&mut nonce).map_err(|_| "could not get randomness".to_owned())?;
        let nonce: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let temporary = temporary_name(name, &nonce);
        let mut options = cap_std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(not(unix))]
        let _ = private;
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            // Replacing a file: private until it gets the target's own permissions.
            // A new file: what `open` would have given it.
            options.mode(if private { 0o600 } else { 0o666 });
        }
        match dir.open_with(&temporary, &options) {
            Ok(file) => return Ok((temporary, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("could not create a temporary file beside it".into())
}

/// The bytes, the old file's permissions, then a flush to disk, so the rename
/// never publishes a file whose contents are still only in memory.
fn fill(
    file: &mut cap_std::fs::File,
    bytes: &[u8],
    existing: Option<&cap_std::fs::Metadata>,
) -> Result<(), String> {
    file.write_all(bytes).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use cap_std::fs::{MetadataExt, PermissionsExt};
        use std::os::fd::AsRawFd;
        if let Some(meta) = existing {
            // Only possible where the core may give files away (it runs as their owner,
            // or as root); otherwise the file becomes the core's, as any editor's save would.
            let _ = unsafe { libc::fchown(file.as_raw_fd(), meta.uid(), meta.gid()) };
            file.set_permissions(cap_std::fs::Permissions::from_mode(meta.mode() & 0o7777))
                .map_err(|error| error.to_string())?;
        }
    }
    #[cfg(not(unix))]
    let _ = existing;
    file.sync_all().map_err(|error| error.to_string())
}

/// Whether a rename failure is another program holding the file, in which
/// case writing in place may still work.
fn in_use(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
            ERROR_UNABLE_TO_MOVE_REPLACEMENT, ERROR_UNABLE_TO_REMOVE_REPLACED,
        };
        matches!(
            error.raw_os_error().unwrap_or_default() as u32,
            ERROR_SHARING_VIOLATION
                | ERROR_LOCK_VIOLATION
                | ERROR_ACCESS_DENIED
                | ERROR_UNABLE_TO_REMOVE_REPLACED
                | ERROR_UNABLE_TO_MOVE_REPLACEMENT
        )
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}

/// Windows has no rename beneath a directory handle in the C library shape,
/// but the kernel has always had one: `FileRenameInfo` resolves the new name
/// against a pinned directory handle, so nothing in the path is looked up by
/// name at the moment of the rename. cap-std's own rename falls back to a
/// concatenated path on Windows — confined in its resolution but not in the
/// final step — so the rename is done on handles here instead.
#[cfg(windows)]
#[allow(unsafe_code)]
mod windows_rename {
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        ReOpenFile, DELETE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, SYNCHRONIZE,
    };

    /// One component, as UTF-16: the target's own name, never a path.
    pub(super) fn wide_name(name: &std::ffi::OsStr) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        name.encode_wide().collect()
    }

    /// A second handle to the same file object with the access a rename needs.
    /// `ReOpenFile` does not resolve anything by name, so the handle it gives
    /// is exactly the file the first handle was.
    pub(super) fn reopen_for_rename(file: &cap_std::fs::File) -> std::io::Result<HANDLE> {
        let handle = unsafe {
            ReOpenFile(
                file.as_raw_handle() as HANDLE,
                DELETE | GENERIC_WRITE | SYNCHRONIZE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                0,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(handle)
    }

    // The rename itself goes through the native system call rather than the
    // Win32 wrapper: `SetFileInformationByHandle` rejects a pinned root
    // directory outright, while the kernel interface has always resolved the
    // new name against it — exactly the beneath-shape the write needs.
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtSetInformationFile(
            file: HANDLE,
            io_status: *mut IoStatus,
            information: *const core::ffi::c_void,
            length: u32,
            class: u32,
        ) -> u32;
        fn RtlNtStatusToDosError(status: u32) -> u32;
    }

    #[repr(C)]
    struct IoStatus {
        status: usize,
        information: usize,
    }

    /// `FileRenameInformation` in the kernel's file-information numbering.
    const FILE_RENAME_INFORMATION: u32 = 10;

    /// The largest a single file name can be: 255 UTF-16 units, plus the
    /// terminator the layout leaves room for.
    const NAME_UNITS: usize = 256;

    #[repr(C)]
    struct RenameInfo {
        flags: u32,
        padding: u32,
        root: HANDLE,
        length: u32,
        name: [u16; NAME_UNITS],
    }

    /// Renames the file `file` is a handle of to `name` inside the directory
    /// `dir` is a handle of, replacing what is there. Neither the file nor the
    /// directory is looked up by name anywhere in this step, and the name is a
    /// single component, so nothing about it can be redirected.
    pub(super) fn rename_beneath(
        file: HANDLE,
        dir: &cap_std::fs::Dir,
        name: &[u16],
    ) -> std::io::Result<()> {
        if name.len() >= NAME_UNITS || name.contains(&0) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "the file name is too long",
            ));
        }
        let mut info = RenameInfo {
            flags: 1, // replace what is there
            padding: 0,
            root: dir.as_raw_handle() as HANDLE,
            length: (name.len() * 2) as u32,
            name: [0u16; NAME_UNITS],
        };
        info.name[..name.len()].copy_from_slice(name);
        let mut io = IoStatus {
            status: 0,
            information: 0,
        };
        let status = unsafe {
            NtSetInformationFile(
                file,
                &mut io,
                &info as *const RenameInfo as *const core::ffi::c_void,
                std::mem::size_of::<RenameInfo>() as u32,
                FILE_RENAME_INFORMATION,
            )
        };
        if status == 0 {
            return Ok(());
        }
        let dos = unsafe { RtlNtStatusToDosError(status) };
        Err(std::io::Error::from_raw_os_error(dos as i32))
    }

    /// An owned raw handle that closes itself.
    pub(super) struct OpenedHandle(HANDLE);

    impl OpenedHandle {
        pub(super) fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OpenedHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    /// An owned duplicate of `file` with exactly the access requested, again
    /// without any path resolution.
    pub(super) fn reopen_with_access(
        file: &cap_std::fs::File,
        access: u32,
    ) -> std::io::Result<OpenedHandle> {
        let handle = unsafe {
            ReOpenFile(
                file.as_raw_handle() as HANDLE,
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                0,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(OpenedHandle(handle))
    }

    /// The owner, group and access entries of `handle`'s file, so a replaced
    /// file's security can be carried onto its replacement, as `ReplaceFileW`
    /// used to do. Best effort: a file without them just keeps the directory's.
    pub(super) struct Security {
        owner: windows_sys::Win32::Security::PSID,
        group: windows_sys::Win32::Security::PSID,
        dacl: *mut windows_sys::Win32::Security::ACL,
        descriptor: windows_sys::Win32::Security::PSECURITY_DESCRIPTOR,
    }

    impl Drop for Security {
        fn drop(&mut self) {
            unsafe {
                let _ = windows_sys::Win32::Foundation::LocalFree(self.descriptor as _);
            }
        }
    }

    pub(super) fn capture_security(file: &cap_std::fs::File) -> Option<Security> {
        use windows_sys::Win32::Security::Authorization::GetSecurityInfo;
        use windows_sys::Win32::Security::{
            DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        };
        let mut owner: windows_sys::Win32::Security::PSID = std::ptr::null_mut();
        let mut group: windows_sys::Win32::Security::PSID = std::ptr::null_mut();
        let mut dacl: *mut windows_sys::Win32::Security::ACL = std::ptr::null_mut();
        let mut descriptor: windows_sys::Win32::Security::PSECURITY_DESCRIPTOR =
            std::ptr::null_mut();
        let done = unsafe {
            GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                &mut group,
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        if done != 0 || descriptor.is_null() {
            return None;
        }
        Some(Security {
            owner,
            group,
            dacl,
            descriptor,
        })
    }

    /// Puts a captured security descriptor on the replacement file. The access
    /// is specific (write the entries, write the owner) rather than full
    /// control, so it works for files the core owns without being admin.
    pub(super) fn apply_security(renamed: &cap_std::fs::File, security: &Security) {
        use windows_sys::Win32::Security::Authorization::SetSecurityInfo;
        use windows_sys::Win32::Security::{
            DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        };
        use windows_sys::Win32::Storage::FileSystem::{WRITE_DAC, WRITE_OWNER};
        let Ok(reopened) = reopen_with_access(renamed, WRITE_DAC | WRITE_OWNER | SYNCHRONIZE)
        else {
            return;
        };
        unsafe {
            let _ = SetSecurityInfo(
                reopened.raw(),
                windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                security.owner,
                security.group,
                security.dacl,
                std::ptr::null(),
            );
        }
    }
}

enum Replaced {
    Done,
    /// Another program holds the file; writing in place may still work.
    InUse(String),
    Failed(String),
}

/// The rename over the target, with the same patience for antivirus scanners,
/// indexers and editors holding the file for a moment as before.
///
/// On unix this is `renameat` beneath the pinned directory, which never
/// resolves the destination by a path. On Windows it is `FileRenameInfo`
/// against the pinned directory's handle — the same race-free shape the
/// kernel offers there — rather than a concatenated path.
fn rename_over(dir: &Dir, temporary: &str, file: &cap_std::fs::File, name: &Path) -> Replaced {
    #[cfg(windows)]
    let _ = temporary;
    #[cfg(not(windows))]
    let _ = file;
    #[cfg(windows)]
    let renamed = windows_rename::reopen_for_rename(file);
    #[cfg(windows)]
    let wide = windows_rename::wide_name(name.as_os_str());
    let mut pause = std::time::Duration::from_millis(25);
    let mut last = None;
    for _ in 0..7 {
        #[cfg(not(windows))]
        let attempt = dir.rename(temporary, dir, name);
        #[cfg(windows)]
        let attempt = match &renamed {
            Ok(handle) => windows_rename::rename_beneath(*handle, dir, &wide),
            Err(error) => Err(std::io::Error::new(error.kind(), error.to_string())),
        };
        match attempt {
            Ok(()) => {
                #[cfg(windows)]
                if let Ok(handle) = renamed {
                    unsafe {
                        let _ = windows_sys::Win32::Foundation::CloseHandle(handle);
                    }
                }
                return Replaced::Done;
            }
            Err(error) if in_use(&error) => {
                last = Some(error);
                std::thread::sleep(pause);
                pause *= 2;
            }
            Err(error) => {
                #[cfg(windows)]
                if let Ok(handle) = renamed {
                    unsafe {
                        let _ = windows_sys::Win32::Foundation::CloseHandle(handle);
                    }
                }
                return Replaced::Failed(error.to_string());
            }
        }
    }
    #[cfg(windows)]
    if let Ok(handle) = renamed {
        unsafe {
            let _ = windows_sys::Win32::Foundation::CloseHandle(handle);
        }
    }
    match last {
        Some(error) => Replaced::InUse(error.to_string()),
        None => Replaced::Failed("the file could not be replaced".to_owned()),
    }
}

/// The old way: truncate and write beneath the pinned directory. Not atomic;
/// used only where replacing the file would do worse (see [`write_bytes`]).
fn write_in_place(dir: &Dir, name: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    let mut file = dir
        .open_with(name, &options)
        .map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())
}

/// Writes `bytes` to `rel` beneath `root` — always either what the file was
/// or what it becomes, never half of each, and never anywhere else: every
/// component of `rel` resolves inside the pinned tree, the temporary file is
/// created inside the pinned parent directory, and the rename never leaves
/// it. A link planted at the target's own name is replaced, never followed.
///
/// What the file was keeps: its permission bits (and owner, where the core
/// may set it) on Unix. A file with several hard links, and on Windows a file
/// another program holds open in a way that forbids replacing it but not
/// writing to it, is written in place instead, as before.
pub(crate) fn write_bytes(root: &Dir, rel: &Path, bytes: &[u8]) -> Result<(), String> {
    let existing = metadata_of(root, rel)?;
    if let Some(meta) = &existing {
        if meta.file_type().is_symlink() {
            return Err("the file was replaced by a link; refusing to write through it".into());
        }
        if meta.is_dir() {
            return Err("the path is a directory".into());
        }
    }
    let (dir, name) = pinned_parent(root, rel)?;
    let name_path = Path::new(&name);
    if let Some(meta) = &existing {
        if !writable(&dir, name_path, meta) {
            return Err(
                "permission denied: the file is read-only; refusing to replace it".to_owned(),
            );
        }
        if hard_linked(meta) {
            return write_in_place(&dir, name_path, bytes);
        }
    }
    sweep_stale(&dir, &name);
    // What the file was keeps its security entries on Windows, carried onto
    // the temporary file before the rename so the swap never publishes a
    // window with the directory's defaults.
    #[cfg(windows)]
    let security = if existing.is_some() {
        dir.open(name_path)
            .ok()
            .and_then(|target| windows_rename::capture_security(&target))
    } else {
        None
    };
    let (temporary, mut file) = create_temporary(&dir, &name, existing.is_some())?;
    let written = fill(&mut file, bytes, existing.as_ref());
    #[cfg(windows)]
    if written.is_ok() {
        if let Some(security) = &security {
            windows_rename::apply_security(&file, security);
        }
    }
    if let Err(error) = written {
        drop(file);
        let _ = dir.remove_file(&temporary);
        return Err(error);
    }
    match rename_over(&dir, &temporary, &file, name_path) {
        Replaced::Done => {
            sync_directory(&dir);
            Ok(())
        }
        Replaced::InUse(why) => {
            let _ = dir.remove_file(&temporary);
            write_in_place(&dir, name_path, bytes).map_err(|in_place| {
                format!("the file is open in another program ({why}) and could not be written either: {in_place}; close it there and try again")
            })
        }
        Replaced::Failed(error) => {
            let _ = dir.remove_file(&temporary);
            Err(error)
        }
    }
}

/// Makes the rename itself survive a power cut. Best effort: not every file system supports it.
fn sync_directory(dir: &Dir) {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::io::FromRawFd;
        // Duplicate the descriptor: closing the borrowed one would end the pin.
        let borrowed = dir.as_raw_fd();
        let duplicated = unsafe { libc::dup(borrowed) };
        if duplicated >= 0 {
            let handle = unsafe { std::fs::File::from_raw_fd(duplicated) };
            let _ = handle.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Removes the file at `rel` beneath `root`, never through a swapped-in link.
pub(crate) fn remove_file(root: &Dir, rel: &Path) -> Result<(), String> {
    let (dir, name) = pinned_parent(root, rel)?;
    dir.remove_file(Path::new(&name))
        .map_err(|error| error.to_string())
}

/// Opens the pinning handle for one workspace root.
pub(crate) fn pin(root: &Path) -> Result<Dir, String> {
    Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|error| error.to_string())
}

/// Writes `bytes` to `path`, confined beneath the workspace root that owns it
/// wherever one does. The one file outside every root — the person's memory
/// file — keeps the path-based write: its exact target was pinned once at
/// registration and no command can broaden it.
pub(crate) fn write_confined(
    workspace: &crate::paths::Workspace,
    path: &Path,
    bytes: &[u8],
) -> Result<(), String> {
    match workspace.beneath(path) {
        Some((root, rel)) => write_bytes(&root, &rel, bytes),
        None => crate::text::write_bytes(path, bytes),
    }
}

/// Removes the file at `path`, confined the same way as [`write_confined`].
pub(crate) fn remove_confined(
    workspace: &crate::paths::Workspace,
    path: &Path,
) -> Result<(), String> {
    match workspace.beneath(path) {
        Some((root, rel)) => remove_file(&root, &rel),
        None => std::fs::remove_file(path).map_err(|error| error.to_string()),
    }
}

/// Creates the directories `path` names, confined the same way: a link swapped
/// in for a component cannot send the new directories outside the tree.
pub(crate) fn create_dirs_confined(
    workspace: &crate::paths::Workspace,
    path: &Path,
) -> Result<(), String> {
    match workspace.beneath(path) {
        Some((root, rel)) => root.create_dir_all(&rel).map_err(|error| error.to_string()),
        None => std::fs::create_dir_all(path).map_err(|error| error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory link needs no privilege on Windows only as a junction;
    /// elsewhere a symlink does.
    #[cfg(windows)]
    fn try_link_dir(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .arg("/c")
            .arg("mklink")
            .arg("/j")
            .arg(link)
            .arg(target)
            .output()
            .expect("mklink runs")
            .status
            .success()
    }

    #[cfg(windows)]
    fn link_dir(link: &Path, target: &Path) {
        assert!(try_link_dir(link, target), "mklink /j failed");
    }

    #[cfg(unix)]
    fn try_link_dir(link: &Path, target: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[cfg(unix)]
    fn link_dir(link: &Path, target: &Path) {
        std::os::unix::fs::symlink(target, link).expect("symlink");
    }

    /// Removing a directory link: a junction is a directory as far as
    /// `remove_dir` is concerned, a symlink a file.
    #[cfg(windows)]
    fn remove_link(link: &Path) {
        let _ = std::fs::remove_dir(link);
    }

    #[cfg(unix)]
    fn remove_link(link: &Path) {
        let _ = std::fs::remove_file(link);
    }

    #[test]
    fn a_write_through_a_link_pointing_outside_is_refused() {
        let outside = crate::testing::TempDir::new("secure-outside");
        let victim = outside.path().join("victim.txt");
        std::fs::write(&victim, "untouched").unwrap();
        let workspace = crate::testing::TempDir::new("secure-work");
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        link_dir(&workspace.path().join("link"), outside.path());

        let outcome = write_bytes(&root, Path::new("link/victim.txt"), b"escaped");
        assert!(
            outcome.is_err(),
            "the write must not follow the link out: {outcome:?}"
        );
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "untouched");
    }

    #[test]
    fn a_write_beside_the_link_itself_lands_inside() {
        let workspace = crate::testing::TempDir::new("secure-ws");
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        write_bytes(&root, Path::new("plain.txt"), b"inside").unwrap();
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("plain.txt")).unwrap(),
            "inside"
        );
    }

    #[test]
    fn an_existing_file_is_replaced_whole() {
        let workspace = crate::testing::TempDir::new("secure-ws");
        let file = workspace.path().join("file.txt");
        std::fs::write(&file, "old contents that are longer").unwrap();
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        write_bytes(&root, Path::new("file.txt"), b"new").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "new");
    }

    #[test]
    fn nested_directories_are_created_inside_and_a_swap_cannot_redirect() {
        let workspace = crate::testing::TempDir::new("secure-ws");
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        root.create_dir_all(Path::new("a/b")).unwrap();
        write_bytes(&root, Path::new("a/b/file.txt"), b"nested").unwrap();
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("a/b/file.txt")).unwrap(),
            "nested"
        );

        // `a` swapped for a link out: every operation beneath must now fail
        // closed, not follow. (The pin on the root is unaffected; `a` itself
        // is re-resolved at use time.)
        let outside = crate::testing::TempDir::new("secure-out");
        std::fs::remove_dir_all(workspace.path().join("a")).unwrap();
        link_dir(&workspace.path().join("a"), outside.path());
        let outcome = write_bytes(&root, Path::new("a/b/file.txt"), b"escaped");
        assert!(outcome.is_err(), "the write must fail closed: {outcome:?}");
        assert!(!outside.path().join("b/file.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_write_keeps_the_files_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let workspace = crate::testing::TempDir::new("secure-ws");
        let file = workspace.path().join("script.sh");
        std::fs::write(
            &file,
            "#!/bin/sh
",
        )
        .unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o750)).unwrap();
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        write_bytes(
            &root,
            Path::new("script.sh"),
            b"#!/bin/sh
echo hi
",
        )
        .unwrap();
        let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o750);
    }

    /// The race itself: one thread keeps swapping `a` between a real directory
    /// and a link out while another writes through it. Either outcome of any
    /// single write — success inside the tree, or failure — is fine; the one
    /// thing that must never happen is the file appearing outside.
    #[test]
    fn a_swap_race_never_writes_outside() {
        let outside = crate::testing::TempDir::new("secure-raceout");
        let workspace = crate::testing::TempDir::new("secure-racews");
        let root_path = workspace.path().canonicalize().unwrap();
        std::fs::create_dir(workspace.path().join("a")).unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let swapping = {
            let stop = stop.clone();
            let workspace = workspace.path().to_path_buf();
            let outside = outside.path().to_path_buf();
            std::thread::spawn(move || {
                let link = workspace.join("a");
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let is_link = link
                        .symlink_metadata()
                        .map(|meta| meta.file_type().is_symlink())
                        .unwrap_or(false);
                    if is_link {
                        remove_link(&link);
                        let _ = std::fs::create_dir(&link);
                    } else {
                        let _ = std::fs::remove_dir_all(&link);
                        try_link_dir(&link, &outside);
                    }
                }
            })
        };
        let root = pin(&root_path).unwrap();
        for round in 0..40 {
            let bytes = format!("round {round}").into_bytes();
            let _ = write_bytes(&root, Path::new("a/file.txt"), &bytes);
            assert!(
                !outside.path().join("file.txt").exists(),
                "round {round}: the write escaped the workspace"
            );
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        swapping.join().unwrap();
    }

    // A file symlink needs no privilege on unix; on Windows it needs one a
    // test cannot assume. The same metadata check runs on both before any
    // handle is opened, so the unix half pins the behavior for both.
    #[cfg(unix)]
    #[test]
    fn a_link_at_the_targets_own_name_is_replaced_not_followed() {
        let outside = crate::testing::TempDir::new("secure-out");
        let victim = outside.path().join("victim.txt");
        std::fs::write(&victim, "untouched").unwrap();
        let workspace = crate::testing::TempDir::new("secure-ws");
        let root = pin(&workspace.path().canonicalize().unwrap()).unwrap();
        std::os::unix::fs::symlink(&victim, workspace.path().join("file.txt")).unwrap();
        let outcome = write_bytes(&root, Path::new("file.txt"), b"escaped");
        assert!(outcome.is_err());
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "untouched");
    }

    /// Run by the test below in a child process: rewrites the file forever until killed.
    #[test]
    fn confined_write_child() {
        let Some(target) = std::env::var_os("KAELVIK_CONFINED_CHILD") else {
            return;
        };
        let target = std::path::PathBuf::from(target);
        let root = pin(target.parent().unwrap()).unwrap();
        let name = Path::new(target.file_name().unwrap());
        let big_a = vec![b'a'; 6 << 20];
        let big_b = vec![b'b'; 4 << 20];
        std::fs::write(target.with_extension("started"), "").unwrap();
        loop {
            write_bytes(&root, name, &big_a).unwrap();
            write_bytes(&root, name, &big_b).unwrap();
        }
    }

    #[test]
    fn a_write_killed_midway_leaves_the_old_file_or_the_new_one() {
        let dir = crate::testing::TempDir::new("secure-kill");
        let target = dir.path().canonicalize().unwrap().join("big.txt");
        std::fs::write(&target, vec![b'a'; 6 << 20]).unwrap();
        let exe = std::env::current_exe().unwrap();
        for round in 0..6u64 {
            let started = target.with_extension("started");
            let _ = std::fs::remove_file(&started);
            let mut child = std::process::Command::new(&exe)
                .args([
                    "--exact",
                    "securefs::tests::confined_write_child",
                    "--nocapture",
                ])
                .env("KAELVIK_CONFINED_CHILD", &target)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            while !started.exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            assert!(started.exists(), "the writing child never started");
            std::thread::sleep(std::time::Duration::from_millis(40 + round * 37));
            child.kill().unwrap();
            child.wait().unwrap();
            let bytes = std::fs::read(&target)
                .unwrap_or_else(|error| panic!("round {round}: the file is gone: {error}"));
            let whole_a = bytes.len() == 6 << 20 && bytes.iter().all(|byte| *byte == b'a');
            let whole_b = bytes.len() == 4 << 20 && bytes.iter().all(|byte| *byte == b'b');
            assert!(
                whole_a || whole_b,
                "round {round}: a killed write left {} bytes that are neither version",
                bytes.len()
            );
        }
    }
}
