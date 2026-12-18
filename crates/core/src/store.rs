//! Conversations at rest. Each one is a file that is only ever added to,
//! every record encrypted on its own, so saving a turn costs the size of the
//! turn and reading a page costs the size of the page, however long the
//! conversation has become.
//!
//! The key is handed over by the host after start, which keeps it wrapped by
//! the operating system's credential store; it is never written by the core.
//! Each record is bound to its conversation and to its position in it, so a
//! record moved, dropped from the middle, or copied in from another
//! conversation fails to open rather than being shown.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::XChaCha20Poly1305;
use serde_json::{json, Map, Value};

const MAGIC: &[u8; 4] = b"CQS1";
const NONCE: usize = 24;
/// One record is one message; anything larger than this is not a message.
const MAX_RECORD: u32 = 64 * 1024 * 1024;

const META: u8 = 1;
const MESSAGE: u8 = 2;
/// Says the conversation is now only its first N messages.
const TRUNCATE: u8 = 3;
const CHECKPOINT: u8 = 4;

pub struct Store {
    dir: PathBuf,
    cipher: XChaCha20Poly1305,
    #[cfg(any(unix, windows))]
    index_lock: Option<crate::filelock::Lock>,
    /// The project these conversations belong to; others are neither listed nor opened.
    workspace: String,
}

/// Where a conversation branched from, fixed when it is created.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lineage {
    pub parent: String,
    /// How many messages of the parent the branch keeps.
    pub fork: usize,
}

#[derive(Default)]
pub struct WriteOptions<'a> {
    pub lineage: Option<Lineage>,
    pub write_id: Option<&'a str>,
    pub expected_revision: Option<u64>,
    /// An explicit withdrawal must also name the length it observed.
    pub truncate_from: Option<usize>,
}

#[derive(Debug)]
pub struct WriteResult {
    pub count: usize,
    pub revision: u64,
    pub applied: bool,
}

struct Description {
    workspace: String,
    title: String,
    lineage: Option<Lineage>,
    created: Option<u64>,
    write: Value,
}

/// Where a record sits in its file, and its place in the sequence.
#[derive(Clone, Copy)]
struct Entry {
    offset: u64,
    length: u32,
    sequence: u64,
}

/// What a pass over a conversation's file found, without opening any message.
#[derive(Default)]
struct Layout {
    messages: Vec<Entry>,
    meta: Option<Entry>,
    checkpoint: Option<Entry>,
    /// Every record in file order, whatever its kind: the replay reader needs
    /// the stream as it was written, including what a later rewind cut off.
    stream: Vec<(u8, Entry)>,
    /// How many records there are; the next one gets this number.
    records: u64,
    /// Where the last whole record ends. Anything after is a write that was cut short.
    end: u64,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

fn failed(what: &str) -> String {
    format!("the conversation store {what}")
}

impl Store {
    pub fn open(dir: &Path, key: &[u8; 32], workspace: &str) -> Result<Self, String> {
        std::fs::create_dir_all(dir)
            .map_err(|error| failed(&format!("cannot be created: {error}")))?;
        #[cfg(any(unix, windows))]
        let index_lock = crate::filelock::Lock::for_file(&dir.join("index.bin"));
        Ok(Self {
            dir: dir.to_path_buf(),
            cipher: XChaCha20Poly1305::new(key.into()),
            #[cfg(any(unix, windows))]
            index_lock,
            workspace: workspace.to_owned(),
        })
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.log"))
    }

    /// What a record is bound to: its conversation, its kind, and its position.
    fn bound_to(id: &str, kind: u8, sequence: u64) -> Vec<u8> {
        let mut bound = id.as_bytes().to_vec();
        bound.push(kind);
        bound.extend_from_slice(&sequence.to_le_bytes());
        bound
    }

    fn seal(&self, id: &str, kind: u8, sequence: u64, value: &Value) -> Result<Vec<u8>, String> {
        let mut nonce = [0u8; NONCE];
        getrandom::fill(&mut nonce).map_err(|_| failed("could not get randomness"))?;
        let text = value.to_string();
        let sealed = self
            .cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: text.as_bytes(),
                    aad: &Self::bound_to(id, kind, sequence),
                },
            )
            .map_err(|_| failed("could not encrypt a record"))?;
        let length = u32::try_from(1 + NONCE + sealed.len())
            .ok()
            .filter(|length| *length <= MAX_RECORD)
            .ok_or_else(|| failed("was given a record that is too large"))?;
        let mut record = Vec::with_capacity(4 + length as usize);
        record.extend_from_slice(&length.to_le_bytes());
        record.push(kind);
        record.extend_from_slice(&nonce);
        record.extend_from_slice(&sealed);
        Ok(record)
    }

    fn unseal(&self, file: &mut File, id: &str, kind: u8, entry: Entry) -> Result<Value, String> {
        let mut record = vec![0u8; entry.length as usize];
        file.seek(SeekFrom::Start(entry.offset + 4))
            .and_then(|_| file.read_exact(&mut record))
            .map_err(|_| failed("could not be read"))?;
        let (nonce, sealed) = record[1..].split_at(NONCE);
        let nonce: [u8; NONCE] = nonce
            .try_into()
            .map_err(|_| failed("holds a malformed record"))?;
        let text = self
            .cipher
            .decrypt((&nonce).into(), Payload { msg: sealed, aad: &Self::bound_to(id, kind, entry.sequence) })
            .map_err(|_| failed("holds a record that does not open: it was altered, moved, or written with a different key"))?;
        serde_json::from_slice(&text).map_err(|_| failed("holds a record that is not valid"))
    }

    /// Read only headers, the final batch boundary and any withdrawals.
    fn layout(&self, file: &mut File, id: &str) -> Result<Layout, String> {
        let size = file
            .metadata()
            .map_err(|_| failed("could not be read"))?
            .len();
        let mut layout = Layout {
            end: 4,
            ..Layout::default()
        };
        let mut magic = [0u8; 4];
        if size < 4
            || file
                .seek(SeekFrom::Start(0))
                .and_then(|_| file.read_exact(&mut magic))
                .is_err()
            || &magic != MAGIC
        {
            return Err(failed("holds a file that is not a conversation"));
        }
        let mut offset = 4u64;
        loop {
            let mut header = [0u8; 5];
            if offset + 5 > size
                || file
                    .seek(SeekFrom::Start(offset))
                    .and_then(|_| file.read_exact(&mut header))
                    .is_err()
            {
                break;
            }
            let length = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
            // A length that runs past the end is a record whose write was interrupted.
            if length < (1 + NONCE) as u32
                || length > MAX_RECORD
                || offset + 4 + u64::from(length) > size
            {
                break;
            }
            let entry = Entry {
                offset,
                length,
                sequence: layout.records,
            };
            layout.stream.push((header[4], entry));
            layout.records += 1;
            offset += 4 + u64::from(length);
            layout.end = offset;
        }
        // The encrypted batch header precedes its messages. A torn batch
        // must not expose a prefix to either the next writer or replay.
        if let Some(&(_, entry)) = layout.stream.iter().rev().find(|(kind, _)| *kind == META) {
            let meta = self.unseal(file, id, META, entry)?;
            if meta["write"]["through"]
                .as_u64()
                .is_some_and(|n| n > layout.records)
            {
                layout.stream.truncate(entry.sequence as usize);
                layout.records = entry.sequence;
                layout.end = entry.offset;
            }
        }
        for &(kind, entry) in &layout.stream {
            match kind {
                META => layout.meta = Some(entry),
                MESSAGE => layout.messages.push(entry),
                CHECKPOINT => layout.checkpoint = Some(entry),
                TRUNCATE => {
                    let keep = self.unseal(file, id, TRUNCATE, entry)?["length"]
                        .as_u64()
                        .filter(|&n| n <= layout.messages.len() as u64)
                        .ok_or_else(|| failed("holds an invalid withdrawal"))?
                        as usize;
                    layout.messages.truncate(keep);
                    layout.checkpoint = None;
                }
                _ => return Err(failed("holds a record of an unknown kind")),
            }
        }
        Ok(layout)
    }

    #[cfg(test)]
    fn append(
        &self,
        id: &str,
        title: &str,
        from: usize,
        messages: &[Value],
        checkpoint: Option<&Value>,
        now: u64,
    ) -> Result<usize, String> {
        self.write(
            id,
            title,
            from,
            messages,
            checkpoint,
            now,
            WriteOptions::default(),
        )
        .map(|result| result.count)
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn append_with_lineage(
        &self,
        id: &str,
        title: &str,
        from: usize,
        messages: &[Value],
        checkpoint: Option<&Value>,
        now: u64,
        lineage: Lineage,
    ) -> Result<usize, String> {
        self.write(
            id,
            title,
            from,
            messages,
            checkpoint,
            now,
            WriteOptions {
                lineage: Some(lineage),
                ..WriteOptions::default()
            },
        )
        .map(|result| result.count)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn write(
        &self,
        id: &str,
        title: &str,
        from: usize,
        messages: &[Value],
        checkpoint: Option<&Value>,
        now: u64,
        options: WriteOptions<'_>,
    ) -> Result<WriteResult, String> {
        if !valid_id(id) {
            return Err("that is not a conversation id".to_owned());
        }
        let WriteOptions {
            lineage,
            write_id,
            truncate_from,
            expected_revision,
        } = options;
        if write_id.is_some_and(|key| !valid_id(key)) {
            return Err("that is not a write id".to_owned());
        }
        if truncate_from.is_some_and(|n| n <= from || !messages.is_empty()) {
            return Err("a withdrawal must only shorten the conversation".to_owned());
        }
        // The offset check and append must share one lock across core processes.
        #[cfg(any(unix, windows))]
        let _guard = self
            .index_lock
            .as_ref()
            .and_then(|lock| lock.acquire())
            .ok_or_else(|| failed("could not be locked"))?;
        let path = self.path(id);
        let mut file = match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(failed(&format!("could not be opened: {error}"))),
        };
        let mut layout = if let Some(file) = &mut file {
            self.layout(file, id)?
        } else {
            Layout::default()
        };
        let fresh = layout.records == 0;
        let existing = match &mut file {
            Some(file) if !fresh => {
                let known = self.described(file, id, &layout)?;
                if known.workspace != self.workspace {
                    return Err("that conversation belongs to another project".to_owned());
                }
                Some(known)
            }
            _ => {
                if let Some(lineage) = &lineage {
                    self.check_lineage(id, lineage)?;
                }
                None
            }
        };
        let lineage = match (
            lineage,
            existing.as_ref().and_then(|known| known.lineage.clone()),
        ) {
            (Some(given), None) if fresh => Some(given),
            (Some(given), Some(known)) if known == given => Some(known),
            (Some(_), Some(_)) => {
                return Err("a conversation's lineage cannot be changed".to_owned());
            }
            (Some(_), None) => {
                return Err("a conversation's lineage is fixed when it is created".to_owned());
            }
            (None, known) => known,
        };
        let count = from
            .checked_add(messages.len())
            .ok_or_else(|| failed("was given an invalid offset"))?;
        let created = existing
            .as_ref()
            .and_then(|known| known.created)
            .unwrap_or(now);
        let save_summary = |end: u64, at: u64| {
            let mut index = self.index();
            let created = index
                .get(id)
                .and_then(|entry| entry["createdAt"].as_u64())
                .unwrap_or(created);
            let mut entry = json!({ "title": title, "workspace": self.workspace, "createdAt": created,
                "updatedAt": at, "count": count, "logEnd": end });
            if let Some(lineage) = &lineage {
                entry["parent"] = json!(lineage.parent);
                entry["fork"] = json!(lineage.fork);
            }
            index.insert(id.to_owned(), entry);
            self.save_index(&index)
        };
        if let (Some(key), Some(known), Some(file)) = (write_id, &existing, &mut file) {
            if known.write["id"].as_str() == Some(key) {
                // Acknowledgement can be lost after the log sync but before
                // the index lands. Verify the exact suffix and repair the index.
                let conflict = || failed("was given a write id for a different batch");
                if known.title != title
                    || known.write["expectedRevision"] != json!(expected_revision)
                    || known.write["through"] != layout.records
                    || known.write["from"] != from
                    || known.write["truncateFrom"] != json!(truncate_from)
                    || known.write["hasCheckpoint"] != checkpoint.is_some()
                    || layout.messages.len() != count
                {
                    return Err(conflict());
                }
                for (entry, expected) in layout.messages[from..].iter().zip(messages) {
                    if self.unseal(file, id, MESSAGE, *entry)? != *expected {
                        return Err(conflict());
                    }
                }
                if let Some(expected) = checkpoint {
                    if self.unseal(
                        file,
                        id,
                        CHECKPOINT,
                        layout.checkpoint.ok_or_else(conflict)?,
                    )? != *expected
                    {
                        return Err(conflict());
                    }
                }
                file.sync_data()
                    .map_err(|_| failed("could not sync the conversation"))?;
                save_summary(layout.end, known.write["at"].as_u64().unwrap_or(now))?;
                return Ok(WriteResult {
                    count,
                    revision: layout.records,
                    applied: false,
                });
            }
        }
        // A withdrawal followed by an append can restore the old message
        // count. The append-only record sequence never moves backwards.
        if expected_revision.is_some_and(|version| version != layout.records) {
            return Err(failed("has a newer revision; reload the conversation"));
        }
        if truncate_from.unwrap_or(from) != layout.messages.len() {
            return Err(format!(
                "the conversation has {} messages; expected {}",
                layout.messages.len(),
                truncate_from.unwrap_or(from)
            ));
        }
        let mut batch = Vec::new();
        let mut add = |kind: u8, value: &Value, layout: &mut Layout| -> Result<(), String> {
            batch.extend(self.seal(id, kind, layout.records, value)?);
            layout.records += 1;
            Ok(())
        };
        if fresh
            || write_id.is_some()
            || existing.as_ref().is_some_and(|known| known.title != title)
        {
            let mut meta =
                json!({ "workspace": self.workspace, "title": title, "createdAt": created });
            if let Some(key) = write_id {
                let through = layout.records
                    + 1
                    + messages.len() as u64
                    + u64::from(truncate_from.is_some())
                    + u64::from(checkpoint.is_some());
                meta["write"] = json!({
                    "id": key, "from": from, "truncateFrom": truncate_from, "through": through,
                    "hasCheckpoint": checkpoint.is_some(), "at": now, "expectedRevision": expected_revision
                });
            }
            if let Some(lineage) = &lineage {
                meta["parent"] = json!(lineage.parent);
                meta["fork"] = json!(lineage.fork);
            }
            add(META, &meta, &mut layout)?;
        }
        if truncate_from.is_some() {
            add(TRUNCATE, &json!({ "length": from }), &mut layout)?;
        }
        for message in messages {
            add(MESSAGE, message, &mut layout)?;
        }
        if let Some(checkpoint) = checkpoint {
            add(CHECKPOINT, checkpoint, &mut layout)?;
        }
        let mut file = match file {
            Some(file) => file,
            None => {
                let mut file = File::create_new(&path)
                    .map_err(|error| failed(&format!("could not be created: {error}")))?;
                file.write_all(MAGIC)
                    .map_err(|_| failed("could not be written"))?;
                layout.end = 4;
                file
            }
        };
        file.set_len(layout.end)
            .and_then(|()| file.seek(SeekFrom::Start(layout.end)))
            .and_then(|_| file.write_all(&batch))
            .and_then(|()| file.sync_data())
            .map_err(|error| failed(&format!("could not be written: {error}")))?;

        save_summary(layout.end + batch.len() as u64, now)?;
        Ok(WriteResult {
            count,
            revision: layout.records,
            applied: true,
        })
    }

    /// The project a conversation belongs to, its title, and where it branched from.
    fn described(&self, file: &mut File, id: &str, layout: &Layout) -> Result<Description, String> {
        let meta = layout
            .meta
            .ok_or_else(|| failed("holds a conversation with no description"))?;
        let mut value = self.unseal(file, id, META, meta)?;
        let lineage = match (value["parent"].as_str(), value["fork"].as_u64()) {
            (Some(parent), Some(fork)) if valid_id(parent) => Some(Lineage {
                parent: parent.to_owned(),
                fork: fork as usize,
            }),
            _ => None,
        };
        Ok(Description {
            workspace: value["workspace"].as_str().unwrap_or_default().to_owned(),
            title: value["title"].as_str().unwrap_or_default().to_owned(),
            lineage,
            created: value["createdAt"].as_u64(),
            write: value["write"].take(),
        })
    }

    /// A branch's parent must be a conversation of the same project, and the
    /// fork cannot point beyond the messages it currently has.
    fn check_lineage(&self, id: &str, lineage: &Lineage) -> Result<(), String> {
        if lineage.parent == id {
            return Err("a conversation cannot branch from itself".to_owned());
        }
        if !valid_id(&lineage.parent) {
            return Err("that is not a parent conversation id".to_owned());
        }
        let mut file = File::open(self.path(&lineage.parent))
            .map_err(|_| "the parent conversation does not exist".to_owned())?;
        let layout = self.layout(&mut file, &lineage.parent)?;
        let parent = self.described(&mut file, &lineage.parent, &layout)?;
        if parent.workspace != self.workspace {
            return Err("the parent conversation belongs to another project".to_owned());
        }
        if lineage.fork > layout.messages.len() {
            return Err("the branch point is beyond the parent conversation".to_owned());
        }
        Ok(())
    }

    /// Up to `limit` messages ending just before message `before` (or at the
    /// end), with where they start and how many there are in all. Only the
    /// messages returned are decrypted.
    pub fn read(&self, id: &str, before: Option<usize>, limit: usize) -> Result<Value, String> {
        if !valid_id(id) {
            return Err("that is not a conversation id".to_owned());
        }
        let mut file = File::open(self.path(id)).map_err(|_| "no such conversation".to_owned())?;
        let layout = self.layout(&mut file, id)?;
        let description = self.described(&mut file, id, &layout)?;
        if description.workspace != self.workspace {
            return Err("that conversation belongs to another project".to_owned());
        }
        let total = layout.messages.len();
        let end = before.unwrap_or(total).min(total);
        let start = end.saturating_sub(limit.max(1));
        let mut messages = Vec::with_capacity(end - start);
        for entry in &layout.messages[start..end] {
            messages.push(self.unseal(&mut file, id, MESSAGE, *entry)?);
        }
        let checkpoint = match layout.checkpoint {
            Some(entry) => self.unseal(&mut file, id, CHECKPOINT, entry)?,
            None => Value::Null,
        };
        let mut page = json!({ "title": description.title, "messages": messages, "start": start, "total": total, "checkpoint": checkpoint, "revision": layout.records });
        if let Some(lineage) = description.lineage {
            page["parent"] = json!(lineage.parent);
            page["fork"] = json!(lineage.fork);
        }
        Ok(page)
    }

    /// Every record at or past sequence `from`, in file order, each opened
    /// and verified as it is read — the replay reader. Unlike `read`, this
    /// returns the raw record stream: a message a later rewind cut off is
    /// still here, because replay answers what happened, not what the
    /// transcript now shows. `next` is the sequence to ask from on the
    /// following pass; `more` says records remain beyond this page. A record
    /// that does not open fails the whole call rather than being skipped:
    /// a gap in replay is an alarm, not a loss to hide.
    pub fn tail(&self, id: &str, from: u64, limit: usize) -> Result<Value, String> {
        if !valid_id(id) {
            return Err("that is not a conversation id".to_owned());
        }
        let mut file = File::open(self.path(id)).map_err(|_| "no such conversation".to_owned())?;
        // One size captured before the scan: `end` and this size describe the
        // same view even if another writer appends afterwards.
        let size = file
            .metadata()
            .map_err(|_| failed("could not be read"))?
            .len();
        let layout = self.layout(&mut file, id)?;
        let description = self.described(&mut file, id, &layout)?;
        if description.workspace != self.workspace {
            return Err("that conversation belongs to another project".to_owned());
        }
        let limit = limit.max(1);
        let mut frames = Vec::new();
        let mut next = from;
        let mut more = false;
        for (kind, entry) in &layout.stream {
            if entry.sequence < from {
                continue;
            }
            if frames.len() == limit {
                more = true;
                break;
            }
            let mut value = self.unseal(&mut file, id, *kind, *entry)?;
            if *kind == META {
                if let Some(meta) = value.as_object_mut() {
                    meta.remove("write");
                }
            }
            let name = match *kind {
                META => "meta",
                MESSAGE => "message",
                TRUNCATE => "truncate",
                CHECKPOINT => "checkpoint",
                other => return Err(failed(&format!("holds a record of unknown kind {other}"))),
            };
            frames.push(json!({ "seq": entry.sequence, "kind": name, "body": value }));
            next = entry.sequence + 1;
        }
        Ok(json!({
            "frames": frames,
            "next": next,
            "more": more,
            "total": layout.records,
            "truncated": size > layout.end,
        }))
    }

    /// This project's conversations, most recently used first.
    pub fn list(&self) -> Vec<Value> {
        let mut sessions: Vec<Value> = self
            .listed_index()
            .into_iter()
            .filter(|(_, entry)| entry["workspace"].as_str() == Some(self.workspace.as_str()))
            .map(|(id, entry)| {
                let mut session = json!({ "id": id, "title": entry["title"], "updatedAt": entry["updatedAt"], "count": entry["count"] });
                if entry["parent"].is_string() && entry["fork"].is_u64() {
                    session["parent"] = entry["parent"].clone();
                    session["fork"] = entry["fork"].clone();
                }
                session
            })
            .collect();
        sessions
            .sort_by_key(|session| std::cmp::Reverse(session["updatedAt"].as_u64().unwrap_or(0)));
        sessions
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        if !valid_id(id) {
            return Err("that is not a conversation id".to_owned());
        }
        #[cfg(any(unix, windows))]
        let _index_guard = self
            .index_lock
            .as_ref()
            .and_then(|lock| lock.acquire())
            .ok_or_else(|| failed("could not be locked"))?;
        let mut index = self.index();
        if index
            .get(id)
            .is_some_and(|entry| entry["workspace"].as_str() != Some(self.workspace.as_str()))
        {
            return Err("that conversation belongs to another project".to_owned());
        }
        // A synced log can exist before its entry reaches the shared index.
        let path = self.path(id);
        match File::open(&path) {
            Ok(mut file) => {
                let layout = self.layout(&mut file, id)?;
                if self.described(&mut file, id, &layout)?.workspace != self.workspace {
                    return Err("that conversation belongs to another project".to_owned());
                }
                drop(file);
                std::fs::remove_file(path)
                    .map_err(|error| failed(&format!("could not be removed: {error}")))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(failed(&format!("could not be opened: {error}"))),
        }
        index.remove(id);
        self.save_index(&index)
    }

    fn index(&self) -> Map<String, Value> {
        self.read_index()
            .unwrap_or_else(|| self.reconcile(Map::new(), false))
    }

    fn read_index(&self) -> Option<Map<String, Value>> {
        std::fs::read(self.dir.join("index.bin"))
            .ok()
            .and_then(|bytes| {
                let (nonce, sealed) = bytes
                    .strip_prefix(MAGIC.as_slice())?
                    .split_at_checked(NONCE)?;
                let nonce: [u8; NONCE] = nonce.try_into().ok()?;
                let text = self
                    .cipher
                    .decrypt(
                        (&nonce).into(),
                        Payload {
                            msg: sealed,
                            aad: b"index",
                        },
                    )
                    .ok()?;
                serde_json::from_slice::<Map<String, Value>>(&text).ok()
            })
    }

    fn listed_index(&self) -> Map<String, Value> {
        #[cfg(any(unix, windows))]
        let Some(_guard) = self.index_lock.as_ref().and_then(|lock| lock.acquire()) else {
            return self.index();
        };
        let index = self.read_index();
        // Never replace an index that failed to authenticate with this key.
        let persist = index.is_some();
        self.reconcile(index.unwrap_or_default(), persist)
    }

    /// An atomic rename can leave a valid but older index after a crash. Only
    /// inspect logs whose committed end is missing or no longer matches.
    fn reconcile(&self, mut index: Map<String, Value>, persist: bool) -> Map<String, Value> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return index;
        };
        let mut seen = std::collections::HashSet::new();
        let mut changed = false;
        for entry in entries {
            // An incomplete directory listing is not evidence of deletion.
            let Ok(entry) = entry else {
                return index;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".log").filter(|id| valid_id(id)) else {
                continue;
            };
            seen.insert(id.to_owned());
            let Ok(info) = entry.metadata() else {
                continue;
            };
            let previous = index.get(id);
            if !info.is_file() || previous.is_some_and(|old| old["logEnd"] == info.len()) {
                continue;
            }
            let Ok(mut file) = File::open(entry.path()) else {
                continue;
            };
            let Ok(layout) = self.layout(&mut file, id) else {
                continue;
            };
            let Some(meta) = layout
                .meta
                .and_then(|meta| self.unseal(&mut file, id, META, meta).ok())
            else {
                continue;
            };
            let modified = info
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |elapsed| elapsed.as_millis() as u64);
            let updated = meta["write"]["at"]
                .as_u64()
                .filter(|_| meta["write"]["through"] == layout.records)
                .or_else(|| {
                    previous
                        .filter(|old| {
                            old["title"] == meta["title"] && old["count"] == layout.messages.len()
                        })
                        .and_then(|old| old["updatedAt"].as_u64())
                })
                .unwrap_or(modified);
            let mut entry = json!({ "title": meta["title"], "workspace": meta["workspace"],
                "createdAt": meta["createdAt"], "updatedAt": updated,
                "count": layout.messages.len(), "logEnd": layout.end });
            if meta["parent"].is_string() && meta["fork"].is_u64() {
                entry["parent"] = meta["parent"].clone();
                entry["fork"] = meta["fork"].clone();
            }
            if previous != Some(&entry) {
                index.insert(id.to_owned(), entry);
                changed = true;
            }
        }
        let before = index.len();
        index.retain(|id, _| seen.contains(id));
        if persist && (changed || before != index.len()) {
            // A read-only disk must not hide an otherwise recoverable conversation.
            let _ = self.save_index(&index);
        }
        index
    }

    fn save_index(&self, index: &Map<String, Value>) -> Result<(), String> {
        let mut nonce = [0u8; NONCE];
        getrandom::fill(&mut nonce).map_err(|_| failed("could not get randomness"))?;
        let text = Value::Object(index.clone()).to_string();
        let sealed = self
            .cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: text.as_bytes(),
                    aad: b"index",
                },
            )
            .map_err(|_| failed("could not encrypt its index"))?;
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&nonce);
        bytes.extend_from_slice(&sealed);
        // Written beside it and moved into place, so a crash leaves the old index or the new one, never half.
        let temporary = self.dir.join("index.tmp");
        std::fs::write(&temporary, bytes)
            .and_then(|()| std::fs::rename(&temporary, self.dir.join("index.bin")))
            .map_err(|error| failed(&format!("could not write its index: {error}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    const ID: &str = "11111111-2222-3333-4444-555555555555";
    const OTHER: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    fn store(dir: &TempDir, key: u8, workspace: &str) -> Store {
        Store::open(dir.path(), &[key; 32], workspace).unwrap()
    }

    fn messages(range: std::ops::Range<usize>) -> Vec<Value> {
        range
            .map(|index| json!({ "role": "user", "content": format!("message {index}") }))
            .collect()
    }

    fn contents(page: &Value) -> Vec<String> {
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["content"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn keeps_a_conversation_across_saves_and_reads_it_back_a_page_at_a_time() {
        let dir = TempDir::new("store");
        let store = store(&dir, 1, "/work");
        assert_eq!(
            store
                .append(ID, "First", 0, &messages(0..3), None, 100)
                .unwrap(),
            3
        );
        assert_eq!(
            store
                .append(
                    ID,
                    "First",
                    3,
                    &messages(3..7),
                    Some(&json!({ "summary": "s", "upTo": 2 })),
                    200
                )
                .unwrap(),
            7
        );

        let last = store.read(ID, None, 3).unwrap();
        assert_eq!(contents(&last), ["message 4", "message 5", "message 6"]);
        assert_eq!(
            (last["start"].as_u64(), last["total"].as_u64()),
            (Some(4), Some(7))
        );
        assert_eq!(last["checkpoint"]["upTo"], 2);
        let earlier = store.read(ID, Some(4), 3).unwrap();
        assert_eq!(contents(&earlier), ["message 1", "message 2", "message 3"]);
        let first = store.read(ID, Some(1), 3).unwrap();
        assert_eq!(
            (contents(&first), first["start"].as_u64()),
            (vec!["message 0".to_owned()], Some(0))
        );
    }

    #[test]
    fn nothing_readable_is_left_on_disk() {
        let dir = TempDir::new("store-plain");
        store(&dir, 1, "/work")
            .append(
                ID,
                "Quarterly numbers",
                0,
                &[json!({ "role": "user", "content": "the launch code is tangerine" })],
                None,
                1,
            )
            .unwrap();
        for entry in std::fs::read_dir(dir.path()).unwrap().flatten() {
            let bytes = std::fs::read(entry.path()).unwrap();
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("tangerine")
                    && !text.contains("Quarterly")
                    && !text.contains("/work"),
                "{:?}",
                entry.path()
            );
        }
    }

    #[test]
    fn dropping_the_end_of_a_conversation_adds_a_record_instead_of_rewriting() {
        let dir = TempDir::new("store-truncate");
        let store = store(&dir, 1, "/work");
        store.append(ID, "T", 0, &messages(0..4), None, 1).unwrap();
        let size = std::fs::metadata(dir.path().join(format!("{ID}.log")))
            .unwrap()
            .len();
        // The last message is withdrawn, then the conversation goes on differently.
        assert!(store.append(ID, "T", 3, &[], None, 2).is_err());
        assert!(store.append(ID, "T", 3, &messages(9..10), None, 2).is_err());
        let withdraw = |expected| {
            store.write(
                ID,
                "T",
                3,
                &[],
                None,
                2,
                WriteOptions {
                    truncate_from: Some(expected),
                    ..WriteOptions::default()
                },
            )
        };
        assert!(withdraw(5).is_err());
        assert_eq!(store.read(ID, None, 10).unwrap()["total"], 4);
        assert_eq!(withdraw(4).unwrap().count, 3);
        assert!(
            std::fs::metadata(dir.path().join(format!("{ID}.log")))
                .unwrap()
                .len()
                > size
        );
        store
            .append(
                ID,
                "T",
                3,
                &[json!({ "role": "user", "content": "instead" })],
                None,
                3,
            )
            .unwrap();
        assert_eq!(
            contents(&store.read(ID, None, 10).unwrap()),
            ["message 0", "message 1", "message 2", "instead"]
        );
        assert!(store.append(ID, "T", 9, &[], None, 4).is_err());
    }

    #[test]
    fn retry_after_lost_ack_verifies_the_batch_without_duplicate_records() {
        let dir = TempDir::new("store-ack");
        let store = store(&dir, 1, "/work");
        let write = |messages: &[Value], checkpoint: Option<&Value>| {
            store.write(
                ID,
                "T",
                0,
                messages,
                checkpoint,
                1,
                WriteOptions {
                    write_id: Some(OTHER),
                    ..WriteOptions::default()
                },
            )
        };
        let checkpoint = json!({"upTo": 1});
        let data = messages(0..2);
        assert!(write(&data, Some(&checkpoint)).unwrap().applied);
        let before = std::fs::read(store.path(ID)).unwrap();
        std::fs::remove_file(dir.path().join("index.bin")).unwrap();
        assert!(!write(&data, Some(&checkpoint)).unwrap().applied);
        assert!(write(&messages(2..4), Some(&checkpoint)).is_err());
        assert!(write(&data, None).is_err());
        assert!(write(&data, Some(&json!({"upTo": 2}))).is_err());
        assert_eq!(std::fs::read(store.path(ID)).unwrap(), before);
        assert_eq!(store.list()[0]["count"], 2);
        assert!(store.tail(ID, 0, 10).unwrap()["frames"][0]["body"]
            .get("write")
            .is_none());
    }

    #[test]
    fn torn_batch_is_not_a_new_offset_and_retries_as_a_unit() {
        let dir = TempDir::new("store-torn");
        let store = store(&dir, 1, "/work");
        store.append(ID, "T", 0, &messages(0..2), None, 1).unwrap();
        let write = || {
            store.write(
                ID,
                "T",
                2,
                &messages(2..5),
                None,
                2,
                WriteOptions {
                    write_id: Some(OTHER),
                    ..WriteOptions::default()
                },
            )
        };
        write().unwrap();
        let mut bytes = std::fs::read(store.path(ID)).unwrap();
        bytes.pop();
        std::fs::write(store.path(ID), bytes).unwrap();
        assert_eq!(store.read(ID, None, 10).unwrap()["total"], 2);
        assert_eq!(store.tail(ID, 0, 10).unwrap()["total"], 3);
        assert_eq!(store.list()[0]["count"], 2);
        assert!(write().unwrap().applied);
        assert_eq!(store.list()[0]["count"], 5);
        assert_eq!(
            store.read(ID, None, 10).unwrap()["messages"],
            json!(messages(0..5))
        );
    }

    #[test]
    fn a_different_key_or_any_tampering_opens_nothing() {
        let dir = TempDir::new("store-tamper");
        let path = dir.path().join(format!("{ID}.log"));
        store(&dir, 1, "/work")
            .append(ID, "T", 0, &messages(0..3), None, 1)
            .unwrap();
        assert!(store(&dir, 2, "/work").read(ID, None, 10).is_err());

        let original = std::fs::read(&path).unwrap();
        // One bit flipped inside the last message.
        let mut flipped = original.clone();
        let last = flipped.len() - 5;
        flipped[last] ^= 1;
        std::fs::write(&path, &flipped).unwrap();
        assert!(store(&dir, 1, "/work")
            .read(ID, None, 10)
            .unwrap_err()
            .contains("does not open"));

        // The same records under another conversation's name.
        std::fs::write(&path, &original).unwrap();
        std::fs::copy(&path, dir.path().join(format!("{OTHER}.log"))).unwrap();
        assert!(store(&dir, 1, "/work").read(OTHER, None, 10).is_err());
        assert_eq!(
            store(&dir, 1, "/work").read(ID, None, 10).unwrap()["total"],
            3
        );
    }

    #[test]
    fn a_write_cut_short_by_a_crash_loses_only_itself() {
        let dir = TempDir::new("store-crash");
        let path = dir.path().join(format!("{ID}.log"));
        let store = store(&dir, 1, "/work");
        store.append(ID, "T", 0, &messages(0..2), None, 1).unwrap();
        let whole = std::fs::read(&path).unwrap();
        store.append(ID, "T", 2, &messages(2..3), None, 2).unwrap();
        let longer = std::fs::read(&path).unwrap();
        // Only part of the third message reached the disk.
        std::fs::write(&path, &longer[..whole.len() + 20]).unwrap();
        assert_eq!(
            contents(&store.read(ID, None, 10).unwrap()),
            ["message 0", "message 1"]
        );
        store.append(ID, "T", 2, &messages(5..6), None, 3).unwrap();
        assert_eq!(
            contents(&store.read(ID, None, 10).unwrap()),
            ["message 0", "message 1", "message 5"]
        );
    }

    #[test]
    fn lists_only_this_projects_conversations_newest_first_and_survives_losing_its_index() {
        let dir = TempDir::new("store-list");
        let mine = store(&dir, 1, "/work");
        mine.append(ID, "Older", 0, &messages(0..1), None, 100)
            .unwrap();
        mine.append(OTHER, "Newer", 0, &messages(0..2), None, 200)
            .unwrap();
        let elsewhere = "99999999-9999-9999-9999-999999999999";
        store(&dir, 1, "/elsewhere")
            .append(elsewhere, "Not mine", 0, &messages(0..1), None, 300)
            .unwrap();

        let titles = |store: &Store| -> Vec<String> {
            store
                .list()
                .iter()
                .map(|session| session["title"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(titles(&mine), ["Newer", "Older"]);
        assert!(mine
            .read(elsewhere, None, 10)
            .unwrap_err()
            .contains("another project"));
        assert!(mine.remove(elsewhere).is_err());
        assert!(mine.append(elsewhere, "Hijack", 1, &[], None, 400).is_err());

        std::fs::remove_file(dir.path().join("index.bin")).unwrap();
        let mut rebuilt = titles(&mine);
        rebuilt.sort();
        assert_eq!(rebuilt, ["Newer", "Older"]);

        mine.remove(ID).unwrap();
        assert_eq!(titles(&mine), ["Newer"]);
        assert!(mine.read(ID, None, 10).is_err());
        assert!(mine.read("../../etc/passwd", None, 1).is_err());
    }

    #[test]
    fn a_valid_stale_index_is_repaired_without_rewriting_conversations() {
        let dir = TempDir::new("store-stale-index");
        let index = dir.path().join("index.bin");
        let writer = store(&dir, 1, "/work");
        writer
            .append(ID, "Parent", 0, &messages(0..1), None, 1)
            .unwrap();
        let old = std::fs::read(&index).unwrap();
        writer
            .write(
                ID,
                "Renamed",
                1,
                &messages(1..2),
                None,
                2,
                WriteOptions {
                    write_id: Some(OTHER),
                    ..WriteOptions::default()
                },
            )
            .unwrap();
        writer
            .write(
                OTHER,
                "Branch",
                0,
                &messages(0..1),
                None,
                3,
                WriteOptions {
                    lineage: Some(Lineage {
                        parent: ID.to_owned(),
                        fork: 1,
                    }),
                    write_id: Some(ID),
                    ..WriteOptions::default()
                },
            )
            .unwrap();
        let branch = std::fs::read(writer.path(OTHER)).unwrap();
        let expected = writer.list();
        assert_eq!(expected[0]["parent"], ID);
        assert_eq!(expected[1]["title"], "Renamed");
        assert_eq!(expected[1]["count"], 2);
        // Both logs were synced, but only the original index survived.
        std::fs::write(&index, &old).unwrap();
        assert!(store(&dir, 2, "/work").list().is_empty());
        assert_eq!(std::fs::read(&index).unwrap(), old);
        let reader = store(&dir, 1, "/work");
        assert_eq!(
            contents(&reader.read(OTHER, None, 1).unwrap()),
            ["message 0"]
        );
        assert_eq!(reader.list(), expected);
        assert_eq!(std::fs::read(writer.path(OTHER)).unwrap(), branch);
        let repaired = std::fs::read(&index).unwrap();
        assert_ne!(repaired, old);
        assert_eq!(store(&dir, 1, "/work").list(), expected);
        assert_eq!(std::fs::read(&index).unwrap(), repaired);

        reader.remove(ID).unwrap();
        std::fs::write(&index, repaired).unwrap();
        assert_eq!(store(&dir, 1, "/work").list(), [expected[0].clone()]);
    }

    #[test]
    fn an_unindexed_conversation_cannot_be_removed_by_another_project() {
        let dir = TempDir::new("store-stale-owner");
        let index = dir.path().join("index.bin");
        let mine = store(&dir, 1, "/work");
        mine.append(ID, "Mine", 0, &messages(0..1), None, 1)
            .unwrap();
        let old = std::fs::read(&index).unwrap();
        let theirs = store(&dir, 1, "/other");
        theirs
            .append(OTHER, "Other", 0, &messages(0..1), None, 2)
            .unwrap();
        std::fs::write(index, old).unwrap();
        assert!(mine.remove(OTHER).is_err());
        assert_eq!(mine.list().len(), 1);
        assert_eq!(theirs.list()[0]["id"], OTHER);
        assert_eq!(theirs.read(OTHER, None, 1).unwrap()["total"], 1);
    }

    #[test]
    fn tail_reads_the_whole_record_stream_in_order_and_pages_forward() {
        let dir = TempDir::new("store-tail");
        let store = store(&dir, 1, "/work");
        store.append(ID, "T", 0, &messages(0..3), None, 1).unwrap();
        // Rewind the last message and go on differently: the withdrawn message
        // stays in the stream because replay answers what happened.
        store
            .write(
                ID,
                "T",
                2,
                &[],
                None,
                2,
                WriteOptions {
                    truncate_from: Some(3),
                    ..WriteOptions::default()
                },
            )
            .unwrap();
        store
            .append(
                ID,
                "T",
                2,
                &[json!({ "role": "user", "content": "instead" })],
                None,
                3,
            )
            .unwrap();

        let first = store.tail(ID, 0, 100).unwrap();
        let kinds: Vec<&str> = first["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|frame| frame["kind"].as_str().unwrap())
            .collect();
        // meta, three messages, the truncate, then the replacement message.
        assert_eq!(
            kinds,
            ["meta", "message", "message", "message", "truncate", "message"]
        );
        let frames = first["frames"].as_array().unwrap();
        // Sequences are contiguous from zero: a gap here would be the alarm.
        for (index, frame) in frames.iter().enumerate() {
            assert_eq!(frame["seq"].as_u64(), Some(index as u64));
        }
        // The rewound message is still in the stream, before the truncate.
        assert_eq!(frames[3]["body"]["content"].as_str(), Some("message 2"));
        assert_eq!(frames[5]["body"]["content"].as_str(), Some("instead"));
        assert_eq!(first["more"].as_bool(), Some(false));
        assert_eq!(first["next"].as_u64(), Some(6));
        assert_eq!(first["total"].as_u64(), Some(6));
        assert_eq!(first["truncated"].as_bool(), Some(false));

        // Paging: two at a time, resuming from `next`.
        let page1 = store.tail(ID, 0, 2).unwrap();
        assert_eq!(page1["frames"].as_array().unwrap().len(), 2);
        assert_eq!(page1["more"].as_bool(), Some(true));
        let page2 = store.tail(ID, page1["next"].as_u64().unwrap(), 2).unwrap();
        assert_eq!(
            page2["frames"][0]["seq"].as_u64(),
            page1["frames"][1]["seq"].as_u64().map(|seq| seq + 1)
        );
        // Nothing new yet: the cursor sits at the end.
        let rest = store.tail(ID, first["next"].as_u64().unwrap(), 10).unwrap();
        assert_eq!(rest["frames"].as_array().unwrap().len(), 0);
        assert_eq!(rest["more"].as_bool(), Some(false));
    }

    #[test]
    fn tail_marks_bytes_after_the_last_whole_record_as_a_cut_tail() {
        let dir = TempDir::new("store-tail-cut");
        let store = store(&dir, 1, "/work");
        store.append(ID, "T", 0, &messages(0..2), None, 1).unwrap();
        let path = dir.path().join(format!("{ID}.log"));
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"half")
            .unwrap();

        let tail = store.tail(ID, 0, 10).unwrap();
        assert_eq!(tail["total"].as_u64(), Some(3));
        assert_eq!(tail["truncated"].as_bool(), Some(true));
        assert_eq!(tail["frames"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn concurrent_index_writers_do_not_lose_entries() {
        let dir = TempDir::new("store-index-lock");
        let writers = (0..6)
            .map(|writer| {
                let dir = dir.path().to_path_buf();
                std::thread::spawn(move || {
                    let store = Store::open(&dir, &[1; 32], "/work").unwrap();
                    for item in 0..4 {
                        let number = writer * 4 + item;
                        let id = format!("{number:08x}-1111-2222-3333-{number:012x}");
                        store
                            .append(
                                &id,
                                "T",
                                0,
                                &[json!({ "role": "user", "content": number.to_string() })],
                                None,
                                number as u64,
                            )
                            .unwrap();
                    }
                })
            })
            .collect::<Vec<_>>();
        for writer in writers {
            writer.join().unwrap();
        }

        let store = store(&dir, 1, "/work");
        assert_eq!(store.list().len(), 24);
    }

    #[test]
    fn tail_refuses_tampering_and_other_projects_rather_than_skipping() {
        let dir = TempDir::new("store-tail-tamper");
        let owner = store(&dir, 1, "/work");
        owner.append(ID, "T", 0, &messages(0..2), None, 1).unwrap();
        // Another project's conversation is not readable even for replay.
        let mine = store(&dir, 1, "/elsewhere");
        assert!(mine.tail(ID, 0, 10).is_err());

        // Flip a byte inside the second record: the whole call fails.
        let path = dir.path().join(format!("{ID}.log"));
        let mut bytes = std::fs::read(&path).unwrap();
        let len = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
        let at = 4 + len + 20;
        bytes[at] ^= 1;
        std::fs::write(&path, bytes).unwrap();
        assert!(owner.tail(ID, 0, 10).is_err());
    }

    #[test]
    fn renaming_a_conversation_keeps_its_messages() {
        let dir = TempDir::new("store-rename");
        let store = store(&dir, 1, "/work");
        store
            .append(ID, "Before", 0, &messages(0..2), None, 1)
            .unwrap();
        store.append(ID, "After", 2, &[], None, 2).unwrap();
        let page = store.read(ID, None, 10).unwrap();
        assert_eq!(
            (page["title"].as_str(), page["total"].as_u64()),
            (Some("After"), Some(2))
        );
    }

    #[test]
    fn lineage_is_sealed_listed_read_back_and_rebuilt() {
        let dir = TempDir::new("store-lineage");
        let store = store(&dir, 1, "/work");
        store
            .append(ID, "Parent", 0, &messages(0..3), None, 1)
            .unwrap();
        let lineage = Lineage {
            parent: ID.to_owned(),
            fork: 2,
        };
        store
            .append_with_lineage(
                OTHER,
                "Branch",
                0,
                &messages(0..2),
                None,
                2,
                lineage.clone(),
            )
            .unwrap();
        // Retrying the creation write with the same lineage is harmless; changing it is not.
        store
            .append_with_lineage(OTHER, "Branch", 2, &[], None, 3, lineage)
            .unwrap();
        assert!(store
            .append_with_lineage(
                OTHER,
                "Branch",
                2,
                &[],
                None,
                4,
                Lineage {
                    parent: ID.to_owned(),
                    fork: 1,
                },
            )
            .is_err());

        // Renaming rewrites the meta record; the lineage must be rewritten with it.
        store.append(OTHER, "Renamed", 2, &[], None, 5).unwrap();
        let page = store.read(OTHER, None, 10).unwrap();
        assert_eq!(page["title"].as_str(), Some("Renamed"));
        assert_eq!(page["parent"].as_str(), Some(ID));
        assert_eq!(page["fork"].as_u64(), Some(2));
        let listed = store
            .list()
            .into_iter()
            .find(|session| session["id"].as_str() == Some(OTHER))
            .unwrap();
        assert_eq!(listed["parent"].as_str(), Some(ID));
        assert_eq!(listed["fork"].as_u64(), Some(2));

        std::fs::remove_file(dir.path().join("index.bin")).unwrap();
        let rebuilt = store
            .list()
            .into_iter()
            .find(|session| session["id"].as_str() == Some(OTHER))
            .unwrap();
        assert_eq!(rebuilt["parent"].as_str(), Some(ID));
        assert_eq!(rebuilt["fork"].as_u64(), Some(2));
    }

    #[test]
    fn lineage_must_point_inside_the_parent_of_the_same_project() {
        let dir = TempDir::new("store-lineage-check");
        let store = store(&dir, 1, "/work");
        store
            .append(ID, "Parent", 0, &messages(0..2), None, 1)
            .unwrap();
        for (parent, fork) in [(OTHER, 0), (ID, 3), ("not-a-conversation", 0)] {
            assert!(store
                .append_with_lineage(
                    "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                    "Branch",
                    0,
                    &[],
                    None,
                    2,
                    Lineage {
                        parent: parent.to_owned(),
                        fork,
                    },
                )
                .is_err());
        }
        assert!(!dir
            .path()
            .join("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.log")
            .exists());
        Store::open(dir.path(), &[1; 32], "/elsewhere")
            .unwrap()
            .append(OTHER, "Elsewhere", 0, &messages(0..1), None, 2)
            .unwrap();
        assert!(store
            .append_with_lineage(
                "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                "Branch",
                0,
                &[],
                None,
                3,
                Lineage {
                    parent: OTHER.to_owned(),
                    fork: 0,
                },
            )
            .is_err());
        let selfish = "cccccccc-cccc-cccc-cccc-cccccccccccc";
        assert!(store
            .append_with_lineage(
                selfish,
                "Itself",
                0,
                &[],
                None,
                2,
                Lineage {
                    parent: selfish.to_owned(),
                    fork: 0,
                },
            )
            .is_err());
        assert!(!dir.path().join(format!("{selfish}.log")).exists());
    }
}
