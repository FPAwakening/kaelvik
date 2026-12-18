//! Text files in the encodings a workspace really holds. Most files are
//! UTF-8, but code written on a Chinese Windows is often GBK (GB18030 is
//! its superset), and some tools write UTF-16 with a byte-order mark.
//! A file is read in whatever it proves to be and written back the same
//! way, so an edit never silently re-encodes someone else's file.

use std::path::Path;

use encoding::{DecoderTrap, EncoderTrap, Encoding};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextEncoding {
    Utf8,
    /// UTF-8 with a leading byte-order mark, which is kept on write.
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    /// GBK and its superset GB18030.
    Gb18030,
}

impl TextEncoding {
    pub fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Utf8Bom => "UTF-8 with BOM",
            Self::Utf16Le => "UTF-16LE",
            Self::Utf16Be => "UTF-16BE",
            Self::Gb18030 => "GBK/GB18030",
        }
    }
}

/// Decodes `bytes` as text, or `None` when they are not text in any
/// encoding we recognize (binary data, most likely).
pub fn decode(bytes: &[u8]) -> Option<(String, TextEncoding)> {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return std::str::from_utf8(rest)
            .ok()
            .map(|text| (text.to_owned(), TextEncoding::Utf8Bom));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return encoding::all::UTF_16LE
            .decode(rest, DecoderTrap::Strict)
            .ok()
            .map(|text| (text, TextEncoding::Utf16Le));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return encoding::all::UTF_16BE
            .decode(rest, DecoderTrap::Strict)
            .ok()
            .map(|text| (text, TextEncoding::Utf16Be));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some((text.to_owned(), TextEncoding::Utf8));
    }
    // Without a mark, a NUL byte means binary data, not text.
    if bytes.contains(&0) {
        return None;
    }
    encoding::all::GB18030
        .decode(bytes, DecoderTrap::Strict)
        .ok()
        .map(|text| (text, TextEncoding::Gb18030))
}

/// `text` in `encoding`, with its byte-order mark where it has one.
pub fn encode(text: &str, encoding: TextEncoding) -> Result<Vec<u8>, String> {
    let unencodable = |_| {
        format!(
            "the new text has characters that cannot be written in this file's encoding ({})",
            encoding.label()
        )
    };
    Ok(match encoding {
        TextEncoding::Utf8 => text.as_bytes().to_vec(),
        TextEncoding::Utf8Bom => [&[0xEF, 0xBB, 0xBF][..], text.as_bytes()].concat(),
        TextEncoding::Utf16Le => [
            vec![0xFF, 0xFE],
            encoding::all::UTF_16LE
                .encode(text, EncoderTrap::Strict)
                .map_err(unencodable)?,
        ]
        .concat(),
        TextEncoding::Utf16Be => [
            vec![0xFE, 0xFF],
            encoding::all::UTF_16BE
                .encode(text, EncoderTrap::Strict)
                .map_err(unencodable)?,
        ]
        .concat(),
        TextEncoding::Gb18030 => encoding::all::GB18030
            .encode(text, EncoderTrap::Strict)
            .map_err(unencodable)?,
    })
}

/// Reads a text file, saying which encoding it was in.
pub fn read(path: &Path) -> Result<(String, TextEncoding), String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    decode(&bytes).ok_or_else(|| {
        "the file is not text in a recognized encoding (UTF-8, UTF-16 with BOM, GBK/GB18030)"
            .to_owned()
    })
}

/// The file's text, or `None` when it is missing or not text.
pub fn read_text(path: &Path) -> Option<String> {
    read(path).ok().map(|(text, _)| text)
}

/// The encoding an existing file is in; a new or unreadable file is UTF-8.
pub fn encoding_of(path: &Path) -> TextEncoding {
    read(path).map_or(TextEncoding::Utf8, |(_, encoding)| encoding)
}

/// Writes `text` in `encoding`, confined beneath the workspace root that owns
/// the path, so
/// a component swapped for a link after the check cannot send it elsewhere;
/// see [`crate::securefs`]. Falls back to the path-based form only for the
/// memory file, which lives outside every root by design.
pub fn write_confined(
    workspace: &crate::paths::Workspace,
    path: &Path,
    text: &str,
    encoding: TextEncoding,
) -> Result<(), String> {
    let bytes = encode(text, encoding)?;
    crate::securefs::write_confined(workspace, path, &bytes)
}

/// Writes `bytes` to `path` so that the file is always either what it was or
/// what it becomes, never half of each, and never missing in between: the
/// same write as beneath a workspace root ([`crate::securefs::write_bytes`]),
/// pinned to the file's own directory. The swap is one rename on a handle on
/// every platform; a write that is killed midway leaves the old file untouched.
///
/// This is the form for the one file outside every root, the person's memory
/// file. What the file was keeps its permissions and security entries; a file
/// with several hard links, and on Windows one another program holds open in
/// a way that forbids replacing it, is written in place instead.
pub fn write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    };
    let name = path.file_name().ok_or("the path names no file")?;
    let pinned = crate::securefs::pin(dir)?;
    crate::securefs::write_bytes(&pinned, Path::new(name), bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::securefs::{temporary_name, STALE_TEMP, TEMP_MARK};

    fn write(path: &Path, text: &str, encoding: TextEncoding) -> Result<(), String> {
        write_bytes(path, &encode(text, encoding)?)
    }

    const GBK_HELLO: &[u8] = &[0xC4, 0xE3, 0xBA, 0xC3, 0xA3, 0xAC, b'a', b'\n'];

    #[test]
    fn recognizes_utf8_gbk_and_marked_encodings() {
        assert_eq!(
            decode("你好".as_bytes()),
            Some(("你好".to_owned(), TextEncoding::Utf8))
        );
        assert_eq!(
            decode(GBK_HELLO),
            Some(("你好，a\n".to_owned(), TextEncoding::Gb18030))
        );
        assert_eq!(
            decode(&[0xEF, 0xBB, 0xBF, b'x']),
            Some(("x".to_owned(), TextEncoding::Utf8Bom))
        );
        assert_eq!(
            decode(&[0xFF, 0xFE, b'h', 0, b'i', 0]),
            Some(("hi".to_owned(), TextEncoding::Utf16Le))
        );
        assert_eq!(decode(&[0x89, b'P', b'N', b'G', 0, 0, 0x80]), None);
    }

    #[test]
    fn writes_back_in_the_same_encoding() {
        for (text, encoding) in [
            ("你好，世界\n", TextEncoding::Gb18030),
            ("x\u{4e2d}", TextEncoding::Utf8Bom),
            ("中文", TextEncoding::Utf16Le),
            ("中文", TextEncoding::Utf16Be),
        ] {
            let bytes = encode(text, encoding).unwrap();
            assert_eq!(decode(&bytes), Some((text.to_owned(), encoding)));
        }
        assert_eq!(
            encode("你好，a\n", TextEncoding::Gb18030).unwrap(),
            GBK_HELLO
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_refuses_a_link_that_appeared_at_the_path() {
        let dir = crate::testing::TempDir::new("text-link");
        let target = dir.path().join("target.txt");
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let error = write(&link, "x", TextEncoding::Utf8).unwrap_err();
        assert!(error.contains("replaced by a link"), "{error}");
        assert!(!target.exists());
        write(&dir.path().join("plain.txt"), "x", TextEncoding::Utf8).unwrap();
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(TEMP_MARK))
            .collect()
    }

    #[test]
    fn a_write_replaces_the_file_whole_and_leaves_nothing_beside_it() {
        let dir = crate::testing::TempDir::new("text-atomic");
        let path = dir.path().join("a.txt");
        write(&path, "first\n", TextEncoding::Utf8).unwrap();
        write(&path, "second, longer\n", TextEncoding::Utf8).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "second, longer\n");
        write(&path, "x", TextEncoding::Utf8).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"x");
        assert!(
            leftovers(dir.path()).is_empty(),
            "{:?}",
            leftovers(dir.path())
        );
    }

    #[test]
    fn a_write_keeps_encoding_mark_and_line_endings() {
        let dir = crate::testing::TempDir::new("text-keep");
        let path = dir.path().join("bom.txt");
        write(&path, "a\r\nb\r\n", TextEncoding::Utf8Bom).unwrap();
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"\xEF\xBB\xBFa\r\nb\r\n".to_vec()
        );
        let gbk = dir.path().join("gbk.txt");
        write(&gbk, "你好，a\n", TextEncoding::Gb18030).unwrap();
        assert_eq!(std::fs::read(&gbk).unwrap(), GBK_HELLO);
        assert_eq!(encoding_of(&gbk), TextEncoding::Gb18030);
    }

    #[cfg(unix)]
    #[test]
    fn a_write_keeps_the_files_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::testing::TempDir::new("text-mode");
        let script = dir.path().join("run.sh");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o751)).unwrap();
        write(&script, "#!/bin/sh\necho hi\n", TextEncoding::Utf8).unwrap();
        let mode = std::fs::metadata(&script).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o751);
        // A new file gets what `open` would have given it, not the temporary file's 0600.
        let fresh = dir.path().join("new.txt");
        write(&fresh, "x", TextEncoding::Utf8).unwrap();
        let mode = std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777;
        assert_ne!(mode, 0o600, "{mode:o}");
        assert!(mode & 0o600 == 0o600, "{mode:o}");
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_file_is_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::testing::TempDir::new("text-readonly");
        let path = dir.path().join("locked.txt");
        std::fs::write(&path, "keep").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
        // Root may write anything; the refusal only shows for an ordinary user.
        let root = std::fs::OpenOptions::new().write(true).open(&path).is_ok();
        let outcome = write(&path, "changed", TextEncoding::Utf8);
        if !root {
            let error = outcome.unwrap_err();
            assert!(error.contains("read-only"), "{error}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "keep");
        }
        assert!(leftovers(dir.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_hard_linked_file_is_written_in_place_so_its_links_stay_one_file() {
        let dir = crate::testing::TempDir::new("text-hardlink");
        let path = dir.path().join("a.txt");
        let other = dir.path().join("b.txt");
        std::fs::write(&path, "old").unwrap();
        std::fs::hard_link(&path, &other).unwrap();
        write(&path, "new", TextEncoding::Utf8).unwrap();
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "new");
    }

    #[test]
    fn a_stale_temporary_file_is_swept_and_a_fresh_one_kept() {
        let dir = crate::testing::TempDir::new("text-sweep");
        let path = dir.path().join("a.txt");
        let stale = dir.path().join(temporary_name("a.txt".as_ref(), "dead"));
        let fresh = dir.path().join(temporary_name("a.txt".as_ref(), "busy"));
        let unrelated = dir.path().join(temporary_name("b.txt".as_ref(), "dead"));
        for leftover in [&stale, &fresh, &unrelated] {
            std::fs::write(leftover, "half").unwrap();
        }
        let long_ago = std::time::SystemTime::now() - 2 * STALE_TEMP;
        for old in [&stale, &unrelated] {
            std::fs::File::options()
                .write(true)
                .open(old)
                .unwrap()
                .set_modified(long_ago)
                .unwrap();
        }
        write(&path, "x", TextEncoding::Utf8).unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists(), "another write may still be using it");
        assert!(unrelated.exists(), "only this file's leftovers are swept");
    }

    /// Run by the test below in a child process: rewrites the file forever until killed.
    #[test]
    fn atomic_write_child() {
        let Some(target) = std::env::var_os("KAELVIK_ATOMIC_CHILD") else {
            return;
        };
        let target = std::path::PathBuf::from(target);
        let big_a = "a".repeat(6 << 20);
        let big_b = "b".repeat(4 << 20);
        std::fs::write(target.with_extension("started"), "").unwrap();
        loop {
            write(&target, &big_a, TextEncoding::Utf8).unwrap();
            write(&target, &big_b, TextEncoding::Utf8).unwrap();
        }
    }

    #[test]
    fn a_write_killed_midway_leaves_the_old_file_or_the_new_one() {
        let dir = crate::testing::TempDir::new("text-kill");
        let target = dir.path().join("big.txt");
        std::fs::write(&target, "a".repeat(6 << 20)).unwrap();
        let exe = std::env::current_exe().unwrap();
        for round in 0..6u64 {
            let started = target.with_extension("started");
            let _ = std::fs::remove_file(&started);
            let mut child = std::process::Command::new(&exe)
                .args(["--exact", "text::tests::atomic_write_child", "--nocapture"])
                .env("KAELVIK_ATOMIC_CHILD", &target)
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
            let bytes = std::fs::read(&target).unwrap();
            let whole_a = bytes.len() == 6 << 20 && bytes.iter().all(|byte| *byte == b'a');
            let whole_b = bytes.len() == 4 << 20 && bytes.iter().all(|byte| *byte == b'b');
            assert!(
                whole_a || whole_b,
                "round {round}: a killed write left {} bytes that are neither version",
                bytes.len()
            );
        }
        // What the kills left beside it is only ever our hidden temporary files.
        for name in leftovers(dir.path()) {
            assert!(
                name.starts_with(".big.txt.kaelvik-") && name.ends_with(".tmp"),
                "{name}"
            );
        }
    }
}
