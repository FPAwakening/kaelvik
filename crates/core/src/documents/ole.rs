//! The pre-XML Office formats (.doc/.xls/.ppt): OLE2 compound files whose
//! streams are read through `cfb`, with each payload format picked apart by
//! hand — Word's piece table, BIFF records, PowerPoint's record tree.
//! A malformed stream is a bad read for that file only, never a panic.

use std::io::{Read, Seek};
use std::path::Path;

use encoding::{DecoderTrap, Encoding};

/// The text of a legacy Office document, routed by the kind the extension claimed.
pub fn extract(path: &Path, kind: &str) -> Result<String, String> {
    let mut file = cfb::open(path).map_err(|error| format!("not a valid {kind}: {error}"))?;
    let text = match kind {
        "legacy Word document" => word(&mut file)?,
        "legacy presentation" => powerpoint(&mut file)?,
        _ => return Err(format!("no reader for a {kind}")),
    };
    if text.trim().is_empty() {
        return Ok(format!("(no extractable text in this {kind})\n"));
    }
    Ok(text)
}

fn stream(file: &mut cfb::CompoundFile<impl Read + Seek>, name: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let reader = file
        .open_stream(name)
        .map_err(|error| format!("the {name} stream could not be opened: {error}"))?;
    reader
        .take(super::MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("the {name} stream could not be read: {error}"))?;
    if bytes.len() as u64 > super::MAX_DOCUMENT_BYTES {
        return Err(format!("the {name} stream exceeds the extraction limit"));
    }
    Ok(bytes)
}

fn u16at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn u32at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// cp1252 (what "ANSI" text means in these formats) or UTF-16LE.
fn ansi(bytes: &[u8]) -> String {
    encoding::all::WINDOWS_1252
        .decode(bytes, DecoderTrap::Replace)
        .unwrap_or_default()
}

fn utf16(bytes: &[u8]) -> String {
    let (pairs, _) = bytes.as_chunks::<2>();
    let pairs: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
    String::from_utf16_lossy(&pairs)
}

/// Control bytes and the private bookkeeping runs these formats carry are
/// not document text; everything printable keeps its character.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\r' | '\n' | '\t' => out.push(ch),
            // Word's control codes in text: cell mark, field marks, page
            // break and the rest collapse to whitespace or a newline.
            '\u{7}' | '\u{c}' => out.push('\n'),
            '\u{13}' | '\u{14}' | '\u{15}' | '\u{8}' => {}
            c if (c as u32) < 0x20 => out.push(' '),
            '\u{fffd}' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

// ---- Word (.doc) ----
// FIB: fWhichTblStm at 0x000A bit 0x0200 picks 1Table/0Table; the piece
// table (CLX) sits at fcClx/lcbClx (0x01A2/0x01A6) in that stream. Each PCD
// maps a character range to bytes: bit 30 of fc means cp1252 at offset/2.

fn word(file: &mut cfb::CompoundFile<std::fs::File>) -> Result<String, String> {
    let document = stream(file, "WordDocument")?;
    if document.len() < 0x1AA {
        return Err("the WordDocument stream is too short to be a .doc".into());
    }
    let table_name = if u16at(&document, 0x0A) & 0x0200 != 0 {
        "1Table"
    } else {
        "0Table"
    };
    let fc_clx = u32at(&document, 0x1A2) as usize;
    let lcb_clx = u32at(&document, 0x1A6) as usize;
    // A .doc without a piece table (very old, never fast-saved) keeps its
    // text between fcMin and fcMac as cp1252.
    if lcb_clx == 0 {
        let (min, max) = (
            u32at(&document, 0x18) as usize,
            u32at(&document, 0x1C) as usize,
        );
        let max = max.min(document.len());
        if min >= max {
            return Ok(String::new());
        }
        return Ok(clean(&ansi(&document[min..max])));
    }
    let table = stream(file, table_name)?;
    if fc_clx + lcb_clx > table.len() {
        return Err("the piece table runs past the table stream".into());
    }
    let clx = &table[fc_clx..fc_clx + lcb_clx];
    // Skip optional Prc entries (0x01) to the Pcdt (0x02 + u32 lcb + PlcPcd).
    let mut at = 0usize;
    let pieces = loop {
        if at >= clx.len() {
            return Err("no piece table in the document".into());
        }
        match clx[at] {
            0x01 => {
                if at + 3 > clx.len() {
                    return Err("a truncated piece table".into());
                }
                at += 3 + u16at(clx, at + 1) as usize;
            }
            0x02 => {
                if at + 5 > clx.len() {
                    return Err("a truncated piece table".into());
                }
                let size = u32at(clx, at + 1) as usize;
                let end = (at + 5 + size).min(clx.len());
                break &clx[at + 5..end];
            }
            _ => return Err("an unreadable piece table".into()),
        }
    };
    if pieces.len() < 4 {
        return Ok(String::new());
    }
    let count = (pieces.len() - 4) / 12;
    let cps = &pieces[..(count + 1) * 4];
    let mut out = String::new();
    for index in 0..count {
        let pcd = (count + 1) * 4 + index * 8;
        if pcd + 8 > pieces.len() {
            break;
        }
        // The CP range must be non-decreasing; a crafted piece table that
        // goes backwards would underflow this subtraction into a huge
        // length, and the multiplication below into a wrapped slice.
        let (hi, lo) = (
            u32at(cps, (index + 1) * 4) as usize,
            u32at(cps, index * 4) as usize,
        );
        let Some(chars) = hi.checked_sub(lo) else {
            break;
        };
        let fc = u32at(pieces, pcd + 2);
        let (offset, bytes) = if fc & 0x4000_0000 != 0 {
            ((fc & 0x3FFF_FFFF) as usize / 2, chars)
        } else {
            let Some(wide) = chars.checked_mul(2) else {
                break;
            };
            (fc as usize, wide)
        };
        let Some(end) = offset.checked_add(bytes) else {
            break;
        };
        if end > document.len() {
            break;
        }
        // An empty piece is legal; it contributes nothing.
        if offset >= end {
            continue;
        }
        let run = &document[offset..end];
        let text = if fc & 0x4000_0000 != 0 {
            ansi(run)
        } else {
            utf16(run)
        };
        out.push_str(&clean(&text));
        out.push('\n');
    }
    Ok(out)
}

// ---- PowerPoint (.ppt) ----
// Records are 8-byte headers (ver/instance u16, type u16, len u32) whose
// containers (ver nibble 0xF) nest; text lives in TextCharsAtom 0x0FA0
// (UTF-16), TextBytesAtom 0x0FA8 (cp1252) and CString 0x0FBA.

fn powerpoint(file: &mut cfb::CompoundFile<std::fs::File>) -> Result<String, String> {
    let document = stream(file, "PowerPoint Document")?;
    let mut out = String::new();
    ppt_records(&document, &mut out, 0);
    Ok(out)
}

fn ppt_records(bytes: &[u8], out: &mut String, depth: usize) {
    if depth > 32 {
        return;
    }
    let mut at = 0usize;
    while at + 8 <= bytes.len() {
        let (ver_inst, kind, len) = (
            u16at(bytes, at),
            u16at(bytes, at + 2),
            u32at(bytes, at + 4) as usize,
        );
        let end = (at + 8 + len).min(bytes.len());
        let body = &bytes[at + 8..end];
        match kind {
            0x0FA0 => {
                let text = utf16(body);
                out.push_str(&clean(&text));
                out.push('\n');
            }
            0x0FA8 | 0x0FBA => {
                let text = ansi(body);
                out.push_str(&clean(&text));
                out.push('\n');
            }
            _ if ver_inst & 0xF == 0xF => ppt_records(body, out, depth + 1),
            _ => {}
        }
        at = end.max(at + 8);
    }
}

// ---- Excel (.xls, BIFF8) ----
// Workbook records are u16 type/u16 len. BOUNDSHEET names the sheets;
// cells arrive as LABELSST (into the shared string table), NUMBER, RK,
// MULRK and BOOLERR; SST strings may continue across CONTINUE records with
// a fresh option byte wherever character data crosses the boundary.

pub(super) fn workbook(
    file: &mut cfb::CompoundFile<impl Read + Seek>,
) -> Result<String, super::spreadsheet::SheetError> {
    use super::spreadsheet::{SheetError as Error, SheetText};

    if file.is_stream("EncryptedPackage") {
        return Err(Error::Encrypted);
    }
    let data = stream(file, "Workbook")
        .or_else(|_| stream(file, "Book"))
        .map_err(|_| Error::Invalid)?;
    let mut out = SheetText::default();
    let mut sheets = std::collections::BTreeMap::<usize, String>::new();
    let mut strings = Vec::new();
    let mut at = 0;
    let mut biff8 = true;
    let mut chinese = false;
    let mut string_result = None;
    while at + 4 <= data.len() {
        let (id, len) = (u16at(&data, at), u16at(&data, at + 2) as usize);
        let end = at + 4 + len;
        let body = data.get(at + 4..end).ok_or(Error::Invalid)?;
        if let Some(name) = sheets.remove(&at) {
            out.sheet(&name)?;
        }
        at = end;
        let decode = |chars: &[u8]| {
            if !biff8 && chinese {
                encoding::all::GB18030
                    .decode(chars, DecoderTrap::Replace)
                    .unwrap_or_default()
            } else {
                ansi(chars)
            }
        };
        match id {
            0x002F => return Err(Error::Encrypted),
            0x0809 if body.len() >= 2 => biff8 = u16at(body, 0) >= 0x0600,
            0x0042 if body.len() == 2 => chinese = u16at(body, 0) == 936,
            0x0085 if body.len() >= 8 => {
                if sheets.len() >= super::MAX_PARTS {
                    return Err(Error::Limit);
                }
                let count = body[6] as usize;
                let name = if biff8 && body[7] & 1 != 0 {
                    utf16(body.get(8..8 + count * 2).ok_or(Error::Invalid)?)
                } else {
                    let begin = if biff8 { 8 } else { 7 };
                    decode(body.get(begin..begin + count).ok_or(Error::Invalid)?)
                };
                let pos = u32at(body, 0) as usize;
                if pos == 0 {
                    out.sheet(&name)?;
                } else {
                    sheets.insert(pos, name);
                }
            }
            0x00FC => {
                let mut parts = vec![body];
                while at + 4 <= data.len() && u16at(&data, at) == 0x003C {
                    if parts.len() >= 65_536 {
                        return Err(Error::Limit);
                    }
                    let next = at + 4 + u16at(&data, at + 2) as usize;
                    parts.push(data.get(at + 4..next).ok_or(Error::Invalid)?);
                    at = next;
                }
                strings = shared_strings(&parts)?;
            }
            0x0207 if body.len() >= 3 => {
                if let Some((row, col)) = string_result.take() {
                    let text = inline_label(body, biff8, decode)?;
                    out.cell(row, col, &text)?;
                }
            }
            _ if body.len() >= 8 => {
                let (row, col) = (u16at(body, 0), u16at(body, 2));
                match id {
                    0x00FD if body.len() >= 10 => {
                        let text = strings.get(u32at(body, 6) as usize).ok_or(Error::Invalid)?;
                        out.cell(row, col, text)?;
                    }
                    0x0204 => out.cell(row, col, &inline_label(&body[6..], biff8, decode)?)?,
                    0x0006 if body.get(12..14) == Some(&[0xff, 0xff]) => match body[6] {
                        0 => string_result = Some((row, col)),
                        1 => out.cell(row, col, if body[8] == 0 { "FALSE" } else { "TRUE" })?,
                        2 => out.cell(row, col, &format!("#ERR{}", body[8]))?,
                        _ => {}
                    },
                    0x0203 | 0x0006 if body.len() >= 14 => {
                        let value = f64::from_le_bytes(body[6..14].try_into().unwrap_or_default());
                        out.cell(row, col, &number(value))?;
                    }
                    0x027E if body.len() >= 10 => {
                        out.cell(row, col, &number(rk(u32at(body, 6))))?
                    }
                    0x00BD => {
                        let (pairs, _) = body[4..body.len() - 2].as_chunks::<6>();
                        for (step, chunk) in pairs.iter().enumerate() {
                            let next = col.checked_add(step as u16).ok_or(Error::Invalid)?;
                            out.cell(row, next, &number(rk(u32at(chunk, 2))))?;
                        }
                    }
                    0x0205 => {
                        let value = if body[7] != 0 {
                            format!("#ERR{}", body[6])
                        } else {
                            (if body[6] != 0 { "TRUE" } else { "FALSE" }).to_owned()
                        };
                        out.cell(row, col, &value)?;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    out.finish()
}

fn inline_label(
    body: &[u8],
    biff8: bool,
    decode: impl Fn(&[u8]) -> String,
) -> Result<String, super::spreadsheet::SheetError> {
    use super::spreadsheet::SheetError;
    let count = u16at(body, 0) as usize;
    if biff8 && body.get(2).is_some_and(|f| f & 1 != 0) {
        Ok(utf16(
            body.get(3..3 + count * 2).ok_or(SheetError::Invalid)?,
        ))
    } else {
        let start = if biff8 { 3 } else { 2 };
        Ok(decode(
            body.get(start..start + count).ok_or(SheetError::Invalid)?,
        ))
    }
}

pub(super) fn column_name(col: u16) -> String {
    let mut name = String::new();
    let mut value = col;
    loop {
        name.insert(0, (b'A' + (value % 26) as u8) as char);
        value /= 26;
        if value == 0 {
            break;
        }
        value -= 1;
    }
    name
}

fn rk(raw: u32) -> f64 {
    let mut value = if raw & 2 != 0 {
        ((raw as i32) >> 2) as f64
    } else {
        f64::from_bits(((raw & 0xFFFF_FFFC) as u64) << 32)
    };
    if raw & 1 != 0 {
        value /= 100.0;
    }
    value
}

fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// The shared string table: `parts` is the SST record body then each
/// CONTINUE body. String headers read across boundaries transparently;
/// only a boundary inside character data carries a new option byte.
fn shared_strings(parts: &[&[u8]]) -> Result<Vec<String>, super::spreadsheet::SheetError> {
    let mut feed = Parts::new(parts);
    feed.skip(8)
        .ok_or(super::spreadsheet::SheetError::Invalid)?;
    let mut strings = Vec::new();
    while let Some(cch) = feed.u16() {
        if strings.len() >= super::spreadsheet::MAX_STRINGS {
            return Err(super::spreadsheet::SheetError::Limit);
        }
        let Some(mut flags) = feed.u8() else { break };
        let wide = flags & 1 != 0;
        let rich = if flags & 8 != 0 {
            feed.u16().unwrap_or(0)
        } else {
            0
        };
        let ext = if flags & 4 != 0 {
            feed.u32().unwrap_or(0)
        } else {
            0
        };
        let mut chars = String::new();
        let mut left = cch as usize;
        while left > 0 {
            let (piece, owed) = feed.chars(left, wide, &mut flags);
            if piece.is_empty() && owed == left {
                break;
            }
            chars.push_str(&piece);
            left = owed;
        }
        // Rich-text runs and the phonetic tail follow the characters.
        let _ = feed.skip(rich as usize * 4 + ext as usize);
        strings.push(chars);
    }
    Ok(strings)
}

/// A byte cursor over consecutive record bodies. Non-character reads cross
/// boundaries silently; `chars` consumes the option byte a boundary plants
/// in front of continuing character data.
struct Parts<'a> {
    parts: &'a [&'a [u8]],
    part: usize,
    at: usize,
}

impl<'a> Parts<'a> {
    fn new(parts: &'a [&'a [u8]]) -> Self {
        Self {
            parts,
            part: 0,
            at: 0,
        }
    }

    fn next(&mut self) -> bool {
        while self.part < self.parts.len() && self.at >= self.parts[self.part].len() {
            self.part += 1;
            self.at = 0;
        }
        self.part < self.parts.len()
    }

    fn u8(&mut self) -> Option<u8> {
        if !self.next() {
            return None;
        }
        let byte = self.parts[self.part][self.at];
        self.at += 1;
        Some(byte)
    }

    fn bytes(&mut self, count: usize) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity(count);
        while out.len() < count {
            if !self.next() {
                return None;
            }
            let take = (count - out.len()).min(self.parts[self.part].len() - self.at);
            out.extend_from_slice(&self.parts[self.part][self.at..self.at + take]);
            self.at += take;
        }
        Some(out)
    }

    fn u16(&mut self) -> Option<u16> {
        let b = self.bytes(2)?;
        Some(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Option<u32> {
        let b = self.bytes(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn skip(&mut self, mut count: usize) -> Option<()> {
        while count > 0 {
            if !self.next() {
                return None;
            }
            let take = count.min(self.parts[self.part].len() - self.at);
            self.at += take;
            count -= take;
        }
        Some(())
    }

    /// Reads up to `left` characters, stopping early at a record boundary —
    /// where the format plants a fresh option byte that may change the
    /// width. Answers (text, characters still owed).
    fn chars(&mut self, left: usize, wide: bool, flags: &mut u8) -> (String, usize) {
        let mut text = String::new();
        let mut left = left;
        let mut wide = wide;
        while left > 0 && self.next() {
            let avail_bytes = self.parts[self.part].len() - self.at;
            let per = if wide { 2 } else { 1 };
            let whole = (avail_bytes / per).min(left);
            if whole == 0 {
                // Boundary mid-character-data: the new part opens with its
                // own option byte.
                self.part += 1;
                self.at = 0;
                if !self.next() {
                    break;
                }
                if let Some(flag) = self.u8() {
                    *flags = flag;
                    wide = flag & 1 != 0;
                }
                continue;
            }
            let bytes = &self.parts[self.part][self.at..self.at + whole * per];
            let run = if wide { utf16(bytes) } else { ansi(bytes) };
            text.push_str(&clean(&run));
            self.at += whole * per;
            left -= whole;
            if left > 0 {
                // Ran out of this record's bytes; the continuation's option
                // byte is consumed on the next pass.
                self.part += 1;
                self.at = 0;
                if !self.next() {
                    break;
                }
                if let Some(flag) = self.u8() {
                    *flags = flag;
                    wide = flag & 1 != 0;
                }
            }
        }
        (text, left)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rk_numbers_decode() {
        assert_eq!(rk((42 << 2) | 2), 42.0);
        assert_eq!(rk(((-42_i32 << 2) | 2) as u32), -42.0);
        assert_eq!(rk((250 << 2) | 3), 2.5);
    }

    #[test]
    fn column_names_are_a1() {
        assert_eq!(column_name(0), "A");
        assert_eq!(column_name(25), "Z");
        assert_eq!(column_name(26), "AA");
        assert_eq!(column_name(27), "AB");
    }

    #[test]
    fn sst_reads_strings_across_a_continue() {
        // Two strings; the second's characters are split by a CONTINUE
        // record that restarts with a fresh option byte.
        let sst_body: &[u8] = &[
            2, 0, 0, 0, // total
            2, 0, 0, 0, // unique
            3, 0, 0, // cch=3, flags=0 (compressed)
            b'a', b'b',
            // boundary falls inside "abc": CONTINUE opens with an option byte
        ];
        let cont: &[u8] = &[0, b'c', 4, 0, 1, b'd', 0, b'e', 0, b'f', 0, b'g', 0];
        let strings = shared_strings(&[sst_body, cont]).unwrap();
        assert_eq!(strings, vec!["abc", "defg"]);
    }

    fn ole_file(path: &Path, streams: &[(&str, Vec<u8>)]) {
        let mut file = cfb::create(path).unwrap();
        for (name, bytes) in streams {
            let mut stream = file.create_stream(name).unwrap();
            std::io::Write::write_all(&mut stream, bytes).unwrap();
        }
    }

    #[test]
    fn a_ppt_yields_its_text_atoms() {
        let dir = crate::testing::TempDir::new("ole");
        let path = dir.path().join("s.ppt");
        // One container record holding a TextCharsAtom ("Hello" UTF-16)
        // and a TextBytesAtom ("world" single-byte).
        let mut body = Vec::new();
        body.extend_from_slice(&0x0010_u16.to_le_bytes()); // container, ver nibble 0
        body.extend_from_slice(&0x0FA0_u16.to_le_bytes());
        body.extend_from_slice(&10_u32.to_le_bytes());
        for ch in "Hello".encode_utf16() {
            body.extend_from_slice(&ch.to_le_bytes());
        }
        body.extend_from_slice(&0x0000_u16.to_le_bytes());
        body.extend_from_slice(&0x0FA8_u16.to_le_bytes());
        body.extend_from_slice(&5_u32.to_le_bytes());
        body.extend_from_slice(b"world");
        let mut stream = Vec::new();
        stream.extend_from_slice(&0x000F_u16.to_le_bytes()); // container
        stream.extend_from_slice(&0x03E8_u16.to_le_bytes());
        stream.extend_from_slice(&(body.len() as u32).to_le_bytes());
        stream.extend_from_slice(&body);
        ole_file(&path, &[("PowerPoint Document", stream)]);
        let text = extract(&path, "legacy presentation").unwrap();
        assert!(text.contains("Hello"), "{text}");
        assert!(text.contains("world"), "{text}");
    }

    #[test]
    fn an_xls_yields_labelled_cells() {
        let dir = crate::testing::TempDir::new("ole");
        let path = dir.path().join("b.xls");
        // BOUNDSHEET then SST("Name","Kaelvik") then LABELSST B2->1.
        let mut data = Vec::new();
        let rec = |data: &mut Vec<u8>, id: u16, body: &[u8]| {
            data.extend_from_slice(&id.to_le_bytes());
            data.extend_from_slice(&(body.len() as u16).to_le_bytes());
            data.extend_from_slice(body);
        };
        let mut sheet = vec![0u8; 6];
        sheet.push(4); // name len
        sheet.push(0); // compressed
        sheet.extend_from_slice(b"Main");
        rec(&mut data, 0x0085, &sheet);
        let mut sst = Vec::new();
        sst.extend_from_slice(&2u32.to_le_bytes());
        sst.extend_from_slice(&2u32.to_le_bytes());
        for text in ["Name", "Kaelvik"] {
            sst.extend_from_slice(&(text.len() as u16).to_le_bytes());
            sst.push(0);
            sst.extend_from_slice(text.as_bytes());
        }
        rec(&mut data, 0x00FC, &sst);
        let mut label = Vec::new();
        label.extend_from_slice(&1u16.to_le_bytes()); // row 1 -> row 2
        label.extend_from_slice(&1u16.to_le_bytes()); // col 1 -> B
        label.extend_from_slice(&0u16.to_le_bytes());
        label.extend_from_slice(&1u32.to_le_bytes()); // sst index
        rec(&mut data, 0x00FD, &label);
        ole_file(&path, &[("Workbook", data)]);
        let text = super::super::read_spreadsheet(std::fs::File::open(path).unwrap()).unwrap();
        assert!(text.contains("Main"), "{text}");
        assert!(text.contains("B2\tKaelvik"), "{text}");
    }

    #[test]
    fn a_doc_yields_its_pieces() {
        let dir = crate::testing::TempDir::new("ole");
        let path = dir.path().join("d.doc");
        // WordDocument: FIB with the 1Table flag set and fcClx=0/lcbClx big
        // enough; the text itself is one compressed piece at offset 0x400.
        let text_bytes = b"Hello .doc world";
        let mut document = vec![0u8; 0x400 + text_bytes.len()];
        document[0x0A] = 0x00;
        document[0x0B] = 0x02; // fWhichTblStm -> 1Table
        document[0x1A2..0x1A6].copy_from_slice(&0u32.to_le_bytes());
        document[0x1A6..0x1AA].copy_from_slice(&21u32.to_le_bytes());
        document[0x400..0x400 + text_bytes.len()].copy_from_slice(text_bytes);
        // CLX: one Pcdt — 2 CPs (0, len) + one PCD with the compressed flag.
        let mut clx = vec![0x02];
        let plc: usize = 8 + 8; // 2 CPs + 1 PCD
        clx.extend_from_slice(&(plc as u32).to_le_bytes());
        clx.extend_from_slice(&0u32.to_le_bytes());
        clx.extend_from_slice(&(text_bytes.len() as u32).to_le_bytes());
        clx.extend_from_slice(&0u16.to_le_bytes());
        clx.extend_from_slice(&(0x4000_0000u32 | (0x400 * 2)).to_le_bytes());
        clx.extend_from_slice(&0u16.to_le_bytes());
        ole_file(&path, &[("WordDocument", document), ("1Table", clx)]);
        let text = extract(&path, "legacy Word document").unwrap();
        assert!(text.contains("Hello .doc world"), "{text}");
    }
}
