//! Extracts readable text from document formats `file_read` would otherwise
//! hand back as bytes: Jupyter notebooks, PDF, and the Office Open XML family
//! (.docx/.xlsx/.pptx, all zip containers of XML parts).

use std::io::Read;
use std::path::Path;

mod ole;
mod scanned;

/// The document kind an extension claims, or `None` for the text reader.
fn claimed_kind(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "pdf" => Some("PDF"),
        "ipynb" => Some("notebook"),
        "docx" => Some("Word document"),
        "xlsx" => Some("spreadsheet"),
        "pptx" => Some("presentation"),
        "doc" => Some("legacy Word document"),
        "xls" => Some("legacy spreadsheet"),
        "ppt" => Some("legacy presentation"),
        _ => None,
    }
}

/// What extraction produced: text the same as any document, and page
/// images for a PDF with no text layer — the model reads those itself.
pub struct Extracted {
    pub text: String,
    pub kind: &'static str,
    pub images: Vec<ExtractedImage>,
}

/// A document bigger than this is never extracted: the reader is a
/// convenience, and a file this size is a job for shell extraction. The
/// input cap alone cannot bound memory — a zip part decompresses at any
/// ratio — so the parts and the output carry their own caps below.
const MAX_DOCUMENT_BYTES: u64 = 64 * 1024 * 1024;

/// One decompressed zip part may weigh at most this. A small archive can
/// carry a part that inflates a thousand-fold; reading it unbounded is
/// the memory-exhaustion vector.
const MAX_PART_BYTES: u64 = 32 * 1024 * 1024;

/// Extracted text stops growing past this. Only a window of it is ever
/// shown, and the accumulation is the memory that matters.
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;

/// The most zip parts extraction reads: a archive of ten thousand tiny
/// slides is not a document to read wholesale.
const MAX_PARTS: usize = 2000;

/// A page image pulled out of a scanned document: media type and the
/// already-encoded bytes, attached to the tool result so a seeing model
/// can read the page.
pub struct ExtractedImage {
    pub media_type: &'static str,
    pub bytes: Vec<u8>,
}

/// Extracts the text of a document path, or `None` to leave it to the text
/// reader. Extraction happens once up front like the image branch: paging
/// windows are taken over the extracted text. The document is hostile input
/// as often as not — a download, an attachment — so the parse is contained:
/// input and output are capped, and a panic in any of the hand-rolled
/// parsers degrades to a bad read for that file instead of killing the core.
pub fn extract(path: &Path) -> Result<Option<Extracted>, String> {
    let Some(kind) = claimed_kind(path) else {
        return Ok(None);
    };
    let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_DOCUMENT_BYTES {
        return Err(format!(
            "the {kind} is {} MB, over the extraction limit; extract what you need with a shell command",
            size / (1024 * 1024)
        ));
    }
    let parsed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut images = Vec::new();
        let text = match kind {
            "notebook" => notebook(path)?,
            "PDF" => pdf(path, &mut images)?,
            "Word document" | "spreadsheet" | "presentation" => office(path, kind)?,
            _ => ole::extract(path, kind)?,
        };
        Ok(Extracted { text, kind, images })
    }));
    match parsed {
        Ok(result) => result.map(|mut extracted| {
            if extracted.text.len() > MAX_TEXT_BYTES {
                cut(&mut extracted.text, MAX_TEXT_BYTES);
                extracted.text.push_str(
                    "\n… extraction cut off here; pull further sections with a shell command\n",
                );
            }
            Some(extracted)
        }),
        Err(_) => Err(format!(
            "extracting the {kind} failed inside the parser; the file is likely malformed"
        )),
    }
}

/// Cuts a string to at most `limit` bytes on a character boundary.
fn cut(text: &mut String, limit: usize) {
    if text.len() <= limit {
        return;
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
}

/// A Jupyter notebook as numbered cells: source, then what it printed.
fn notebook(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let book: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("not a notebook: {e}"))?;
    let cells = book["cells"].as_array().ok_or("not a notebook: no cells")?;
    let mut out = String::new();
    for (index, cell) in cells.iter().enumerate() {
        let kind = cell["cell_type"].as_str().unwrap_or("cell");
        out.push_str(&format!("=== cell {} ({kind}) ===\n", index + 1));
        for line in cell["source"].as_array().into_iter().flatten() {
            out.push_str(line.as_str().unwrap_or_default());
            if !out.ends_with('\n') {
                out.push('\n');
            }
        }
        for output in cell["outputs"].as_array().into_iter().flatten() {
            for line in output["text"].as_array().into_iter().flatten() {
                out.push_str(line.as_str().unwrap_or_default());
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            // Rich outputs (streams, execute_result, display_data) carry their
            // text in data["text/plain"]; images and other media are omitted.
            if let Some(data) = output["data"].as_object() {
                if let Some(plain) = data.get("text/plain") {
                    for line in plain.as_array().into_iter().flatten() {
                        out.push_str(line.as_str().unwrap_or_default());
                        if !out.ends_with('\n') {
                            out.push('\n');
                        }
                    }
                    let media: Vec<_> = data
                        .keys()
                        .filter(|key| key.as_str() != "text/plain")
                        .cloned()
                        .collect();
                    if !media.is_empty() {
                        out.push_str(&format!("[output omitted: {}]\n", media.join(", ")));
                    }
                }
            }
        }
    }
    Ok(out)
}

/// A PDF's text, in the order its content streams give it. A PDF with no
/// text layer is usually a scan: its embedded page images are handed back
/// as attachments the model can look at, which is the closest thing to
/// OCR without a recogniser.
fn pdf(path: &Path, images: &mut Vec<ExtractedImage>) -> Result<String, String> {
    let text = pdf_extract::extract_text(path)
        .map_err(|e| format!("could not extract text from the PDF: {e}"))?;
    if text.trim().is_empty() {
        *images = scanned::page_images(path);
        if images.is_empty() {
            return Ok(
                "(no extractable text — the PDF may be scanned images or encrypted)\n".to_owned(),
            );
        }
        return Ok(format!(
            "(no text layer — {} page image{} attached for you to read)\n",
            images.len(),
            if images.len() == 1 { "" } else { "s" }
        ));
    }
    Ok(text)
}

/// Text of an OOXML package. The parts that carry it differ per format:
/// Word keeps paragraphs in word/document.xml, slides in ppt/slides/*.xml,
/// sheets in xl/worksheets/*.xml with strings pooled in xl/sharedStrings.xml.
fn office(path: &Path, kind: &str) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("not a valid {kind}: {e}"))?;
    let mut parts = Vec::new();
    let mut shared: Vec<String> = Vec::new();
    // The XML kept in memory across all parts together stays under a total
    // budget: the per-part cap alone would still multiply by the part count.
    let mut budget = 2 * MAX_PART_BYTES;
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(|e| e.to_string())?;
        let name = entry.name().to_owned();
        let wanted = match kind {
            "Word document" => name == "word/document.xml",
            "presentation" => name.starts_with("ppt/slides/slide") && name.ends_with(".xml"),
            "spreadsheet" => {
                name == "xl/sharedStrings.xml"
                    || (name.starts_with("xl/worksheets/") && name.ends_with(".xml"))
            }
            _ => false,
        };
        if !wanted || parts.len() >= MAX_PARTS || budget == 0 {
            continue;
        }
        // Inflation is unbounded in a zip: read no more than the part cap,
        // so a compressed bomb is cut rather than expanded into memory.
        // Bytes first, because a cut can land mid-character.
        let mut bytes = Vec::new();
        entry
            .take(MAX_PART_BYTES.min(budget))
            .read_to_end(&mut bytes)
            .map_err(|e| format!("cannot read {name}: {e}"))?;
        budget = budget.saturating_sub(bytes.len() as u64);
        let xml = String::from_utf8_lossy(&bytes).into_owned();
        if name == "xl/sharedStrings.xml" {
            shared = shared_strings(&xml);
        } else {
            parts.push((name, xml));
        }
    }
    // Sheets are read in the archive's order; slides the same, which is the slide order.
    let mut out = String::new();
    for (name, xml) in parts {
        if kind == "spreadsheet" {
            out.push_str(&format!("=== {name} ===\n"));
            out.push_str(&sheet_cells(&xml, &shared));
        } else if kind == "presentation" {
            out.push_str(&format!("=== {name} ===\n"));
            out.push_str(&xml_text(&xml));
        } else {
            out.push_str(&xml_text(&xml));
        }
    }
    if out.trim().is_empty() {
        return Ok(format!("(no extractable text in this {kind})\n"));
    }
    Ok(out)
}

/// Pulls the runs of `<w:t>`/`<a:t>` text out of an XML part; paragraph ends
/// (`</w:p>`, `</a:p>`, `</a:tr>`) become newlines, entities are unescaped.
fn xml_text(xml: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(open) = rest.find('<') {
        let Some(end) = rest[open..].find('>') else {
            break;
        };
        let tag = &rest[open + 1..open + end];
        let (name, closing) = match tag.strip_prefix('/') {
            Some(name) => (name.trim_end(), true),
            None => (tag.split([' ', '/', '\t']).next().unwrap_or(""), false),
        };
        if closing && (name == "w:p" || name == "a:p" || name == "a:tr" || name == "w:tr") {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
        } else if !closing && (name == "w:t" || name == "a:t" || name == "t") {
            // Element text runs until the matching close tag.
            if let Some(close) = rest[open + end + 1..].find("</") {
                let inner = &rest[open + end + 1..open + end + 1 + close];
                out.push_str(&unescape(inner));
            }
        }
        rest = &rest[open + end + 1..];
    }
    out
}

/// `xl/sharedStrings.xml`: each `<si>` is one pooled string (concatenated `<t>`s).
fn shared_strings(xml: &str) -> Vec<String> {
    let mut strings = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<si>") {
        let end = rest[start..]
            .find("</si>")
            .map(|at| start + at)
            .unwrap_or(rest.len());
        strings.push(xml_text(&rest[start + 4..end]));
        rest = &rest[end..];
    }
    strings
}

/// `xl/worksheets/sheetN.xml` as `ref\tvalue` lines, resolving pooled strings.
fn sheet_cells(xml: &str, shared: &[String]) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(open) = rest.find("<c ") {
        let head_end = match rest[open..].find('>') {
            Some(end) => open + end,
            None => break,
        };
        let head = &rest[open + 3..head_end];
        let close = rest[head_end..]
            .find("</c>")
            .map(|at| head_end + at)
            .unwrap_or(head_end);
        let body = &rest[head_end + 1..close];
        let cell_ref = attr(head, "r");
        let shared_index = attr(head, "t") == "s";
        let value = element(body, "v").or_else(|| element(body, "t"));
        if let Some(value) = value {
            let shown = if shared_index {
                value
                    .trim()
                    .parse::<usize>()
                    .ok()
                    .and_then(|at| shared.get(at).cloned())
                    .unwrap_or_default()
            } else {
                unescape(&value)
            };
            out.push_str(&format!("{cell_ref}\t{shown}\n"));
        }
        rest = &rest[close..];
    }
    out
}

/// `name="value"` out of a tag's head.
fn attr(head: &str, name: &str) -> String {
    let needle = format!("{name}=\"");
    let Some(at) = head.find(&needle) else {
        return String::new();
    };
    let rest = &head[at + needle.len()..];
    rest.split('"').next().unwrap_or("").to_owned()
}

/// The text of the first `<name>...</name>` in `body`.
fn element(body: &str, name: &str) -> Option<String> {
    let open = body.find(&format!("<{name}>"))?;
    let close = body[open..].find(&format!("</{name}>"))?;
    Some(body[open + name.len() + 2..open + close].to_owned())
}

/// The five predefined XML entities.
fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn notebook_cells_and_outputs_become_text() {
        let dir = crate::testing::TempDir::new("doc");
        let path = dir.path().join("n.ipynb");
        std::fs::write(
            &path,
            r##"{"cells":[
              {"cell_type":"markdown","source":["# Title\n","body"]},
              {"cell_type":"code","source":["print(1)"],"outputs":[
                {"output_type":"stream","name":"stdout","text":["1\n"]},
                {"output_type":"display_data","data":{"text/plain":["fig"],"image/png":"..."}}
              ]}
            ]}"##,
        )
        .unwrap();
        let extracted = extract(&path).unwrap().unwrap();
        assert_eq!(extracted.kind, "notebook");
        assert!(extracted.text.contains("cell 1 (markdown)"));
        assert!(extracted.text.contains("# Title"));
        assert!(extracted.text.contains("print(1)"));
        assert!(extracted.text.contains("[output omitted: image/png]"));
    }

    #[test]
    fn a_docx_yields_its_paragraph_text() {
        let dir = crate::testing::TempDir::new("doc");
        let path = dir.path().join("d.docx");
        make_zip(
            &path,
            &[(
                "word/document.xml",
                "<w:doc><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t> world</w:t></w:r></w:p><w:p><w:r><w:t>Second &amp; co</w:t></w:r></w:p></w:body></w:doc>",
            )],
        );
        let extracted = extract(&path).unwrap().unwrap();
        assert_eq!(extracted.kind, "Word document");
        assert!(extracted.text.contains("Hello world"), "{}", extracted.text);
        assert!(extracted.text.contains("Second & co"), "{}", extracted.text);
    }

    #[test]
    fn a_sheet_resolves_shared_strings() {
        let dir = crate::testing::TempDir::new("doc");
        let path = dir.path().join("b.xlsx");
        make_zip(
            &path,
            &[
                (
                    "xl/sharedStrings.xml",
                    "<sst><si><t>Name</t></si><si><t>Kaelvik</t></si></sst>",
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    "<worksheet><sheetData><row><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c></row></sheetData></worksheet>",
                ),
            ],
        );
        let extracted = extract(&path).unwrap().unwrap();
        assert!(extracted.text.contains("A1\tName"), "{}", extracted.text);
        assert!(extracted.text.contains("B1\tKaelvik"), "{}", extracted.text);
    }

    #[test]
    fn a_malformed_document_is_a_bad_read_never_a_crash() {
        // Garbage bytes under a document extension: the hand-rolled parsers
        // meet hostile input, and extraction must degrade to an error (or an
        // empty read), never take the core down with it.
        let dir = crate::testing::TempDir::new("doc");
        for name in [
            "bad.doc", "bad.xls", "bad.ppt", "bad.docx", "bad.xlsx", "bad.pdf",
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"not a document at all").unwrap();
            let _ = extract(&path);
        }
    }

    #[test]
    fn a_document_over_the_size_limit_is_refused_before_parsing() {
        let dir = crate::testing::TempDir::new("doc");
        let path = dir.path().join("huge.pdf");
        // Sparse writes keep the test fast; only the length matters.
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_DOCUMENT_BYTES + 1).unwrap();
        drop(file);
        let error = extract(&path).err().unwrap_or_default();
        assert!(error.contains("over the extraction limit"), "{error}");
    }

    #[test]
    fn a_piece_table_going_backwards_does_not_panic() {
        // The piece table maps character positions into the document stream;
        // a crafted one with non-monotonic positions used to underflow a
        // subtraction into a huge slice length.
        let dir = crate::testing::TempDir::new("doc");
        let path = dir.path().join("crafted.doc");
        let mut document = vec![0u8; 0x400];
        // fWhichTblStm: use 0Table.
        document[0x0A] = 0x00;
        document[0x0B] = 0x00;
        // fcClx = 0, lcbClx = piece table length.
        let clx_len: u32 = 5 + 4 + 4 * 4 + 2 * 8;
        document[0x1A2..0x1A6].copy_from_slice(&0u32.to_le_bytes());
        document[0x1A6..0x1AA].copy_from_slice(&clx_len.to_le_bytes());
        // Piece table in the table stream: Pcdt with two pieces whose CPs go
        // backwards (the second range ends before it begins).
        let mut table = vec![0x02u8];
        table.extend_from_slice(&(clx_len - 5).to_le_bytes());
        for cp in [0u32, 100, 50] {
            table.extend_from_slice(&cp.to_le_bytes());
        }
        for _ in 0..2 {
            table.extend_from_slice(&[0u8; 2]);
            table.extend_from_slice(&0u32.to_le_bytes());
            table.extend_from_slice(&[0u8; 4]);
        }
        ole_file_cfb(&path, &document, &table);
        // Must not panic; whatever it yields is a bad read at worst.
        let _ = extract(&path);
    }

    fn ole_file_cfb(path: &Path, document: &[u8], table: &[u8]) {
        let mut file = cfb::create(path).unwrap();
        let mut stream = file.create_stream("WordDocument").unwrap();
        std::io::Write::write_all(&mut stream, document).unwrap();
        let mut stream = file.create_stream("0Table").unwrap();
        std::io::Write::write_all(&mut stream, table).unwrap();
    }

    fn make_zip(path: &Path, files: &[(&str, &str)]) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        for (name, body) in files {
            zip.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }
}
