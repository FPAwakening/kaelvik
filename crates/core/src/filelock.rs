//! Small cooperative locks shared by the local append-only files.
//!
//! These locks are not a defence against a malicious local process that
//! writes the files directly. They serialize the cores themselves across
//! processes, which is what the audit log and conversation index need.

use std::path::{Path, PathBuf};

/// Canonicalizing the data file itself depends on whether it exists yet.
/// Canonicalize its directory instead, then append the plain file name, so
/// the first writer and every later writer derive the same lock identity.
fn normalized(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|parent| parent.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()),
    }
}

/// Collisions only serialize unrelated files; they never mix them up.
fn fingerprint(path: &Path) -> u64 {
    let path = normalized(path);
    let text = path.as_os_str().to_string_lossy();
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(unix)]
mod platform {
    #![allow(unsafe_code)]

    use std::fs::{File, OpenOptions};
    use std::os::fd::AsRawFd;
    use std::path::{Path, PathBuf};

    /// A flock file: beside the protected data file, or named for it in a
    /// directory that may not live beside it.
    pub struct PlatformLock {
        file: File,
    }

    pub struct PlatformGuard<'a> {
        lock: &'a PlatformLock,
    }

    fn lock_path(path: &Path) -> PathBuf {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        if name.is_empty() {
            name.push("data");
        }
        name.push(".lock");
        path.with_file_name(name)
    }

    impl PlatformLock {
        pub fn new(path: &Path) -> Option<Self> {
            Self::at(&lock_path(path))
        }

        /// A lock file inside `dir`, named for the protected file, so the
        /// directory holding the data stays clean (workspace files).
        pub fn in_dir(path: &Path, dir: &Path) -> Option<Self> {
            std::fs::create_dir_all(dir).ok()?;
            Self::at(&dir.join(format!("{:016x}.lock", super::fingerprint(path))))
        }

        fn at(lock: &Path) -> Option<Self> {
            let file = OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(lock)
                .ok()?;
            Some(Self { file })
        }

        pub fn acquire(&self) -> Option<PlatformGuard<'_>> {
            // SAFETY: the descriptor is open and flock only changes this open
            // file description's cooperative lock state.
            let locked = unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_EX) } == 0;
            locked.then_some(PlatformGuard { lock: self })
        }
    }

    impl Drop for PlatformGuard<'_> {
        fn drop(&mut self) {
            // SAFETY: the descriptor is still owned by `lock`; failure only
            // means the close that follows will release the lock anyway.
            unsafe {
                libc::flock(self.lock.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    #![allow(unsafe_code)]

    use std::path::Path;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, ReleaseMutex, WaitForSingleObject, INFINITE,
    };

    /// A named mutex in this user's session, shared by every core writing the file.
    pub struct PlatformLock {
        handle: HANDLE,
    }

    pub struct PlatformGuard<'a> {
        lock: &'a PlatformLock,
    }

    fn key(path: &Path) -> String {
        format!(r"Local\kaelvik-file-{:016x}", super::fingerprint(path))
    }

    impl PlatformLock {
        pub fn new(path: &Path) -> Option<Self> {
            Self::in_dir(path, path)
        }

        /// The named mutex identifies the data file itself; `dir` is only the
        /// unix signature's lock-file home and is ignored here.
        pub fn in_dir(path: &Path, _dir: &Path) -> Option<Self> {
            let mut wide: Vec<u16> = key(path).encode_utf16().collect();
            wide.push(0);
            // SAFETY: null attributes ask for an object that is not inherited;
            // the name is null-terminated and the returned handle is checked before use.
            let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
            if handle.is_null() {
                None
            } else {
                Some(Self { handle })
            }
        }

        pub fn acquire(&self) -> Option<PlatformGuard<'_>> {
            // SAFETY: the handle is a live mutex owned by this object. Waiting
            // has no memory-safety effect; WAIT_ABANDONED still means acquired.
            let waited = unsafe { WaitForSingleObject(self.handle, INFINITE) };
            (waited == WAIT_OBJECT_0 || waited == WAIT_ABANDONED)
                .then_some(PlatformGuard { lock: self })
        }
    }

    impl Drop for PlatformLock {
        fn drop(&mut self) {
            // SAFETY: the handle came from CreateMutexW and is closed once here.
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }

    impl Drop for PlatformGuard<'_> {
        fn drop(&mut self) {
            // SAFETY: acquiring the guard means this thread owns the mutex.
            unsafe {
                ReleaseMutex(self.lock.handle);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_mutex_name_does_not_depend_on_the_data_file_existing() {
            let dir = crate::testing::TempDir::new("filelock-key");
            let path = dir.path().join("index.bin");
            let before = key(&path);
            std::fs::write(&path, b"data").unwrap();
            assert_eq!(before, key(&path));
        }
    }
}

/// A cooperative lock for one local file.
pub struct Lock {
    inner: platform::PlatformLock,
}

/// The held lock. Dropping it releases the platform lock.
pub type Guard<'a> = platform::PlatformGuard<'a>;

impl Lock {
    /// Opens or creates the lock protecting `path`. The path is the data file;
    /// Unix derives a sidecar lock file from it, while Windows uses its name
    /// to name a session-local mutex.
    pub fn for_file(path: &std::path::Path) -> Option<Self> {
        platform::PlatformLock::new(path).map(|inner| Self { inner })
    }

    /// The lock protecting `path`, with the lock itself kept inside `dir`
    /// instead of beside the data file — for files in a directory that must
    /// stay clean, like the workspace. Windows ignores `dir`: the mutex is
    /// already named for the data file.
    pub fn for_file_in(path: &std::path::Path, dir: &std::path::Path) -> Option<Self> {
        platform::PlatformLock::in_dir(path, dir).map(|inner| Self { inner })
    }

    /// Waits for the lock. `None` means the platform lock failed; callers
    /// decide whether their operation may continue without it.
    pub fn acquire(&self) -> Option<Guard<'_>> {
        self.inner.acquire()
    }
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;

    #[test]
    fn a_lock_held_serializes_a_second_waiter() {
        let dir = crate::testing::TempDir::new("filelock");
        let data = dir.path().join("data.txt");
        std::fs::write(&data, b"x").unwrap();
        let locks = dir.path().join("locks");
        let lock = Lock::for_file_in(&data, &locks).unwrap();
        let guard = lock.acquire().unwrap();

        let other = dir.path().to_path_buf();
        let (sent, received) = std::sync::mpsc::channel::<()>();
        let waiting = std::thread::spawn(move || {
            let lock = Lock::for_file_in(&other.join("data.txt"), &other.join("locks")).unwrap();
            let _guard = lock.acquire().unwrap();
            let _ = sent.send(());
        });

        // While the first guard is held, the second waiter's acquire cannot return.
        assert!(received
            .recv_timeout(std::time::Duration::from_millis(300))
            .is_err());
        drop(guard);
        received
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the second waiter acquires once the guard is dropped");
        waiting.join().unwrap();
        #[cfg(unix)]
        assert!(locks
            .join(format!("{:016x}.lock", fingerprint(&data)))
            .exists());
        #[cfg(unix)]
        assert!(!data.with_file_name("data.txt.lock").exists());
    }
}
