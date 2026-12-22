use super::{
    ole, unescape, xml_text, MAX_DOCUMENT_BYTES, MAX_PARTS, MAX_PART_BYTES, MAX_TEXT_BYTES,
};
use std::collections::HashMap;
use std::io::{Cursor, Read};

pub(super) const MAX_STRINGS: usize = 1_000_000;

#[derive(Debug, PartialEq)]
#[repr(u8)]
pub enum SheetError {
    Invalid = 2,
    Limit,
    Encrypted,
    Empty,
}

impl std::fmt::Display for SheetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Invalid => "invalid spreadsheet, try saving it as .xlsx or .csv",
            Self::Limit => "spreadsheet exceeds the extraction limit, export a smaller range",
            Self::Encrypted => "the spreadsheet is encrypted",
            Self::Empty => "the spreadsheet has no extractable cell values",
        })
    }
}

pub fn read_spreadsheet(reader: impl Read) -> Result<String, SheetError> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SheetError::Invalid)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(SheetError::Limit);
    }
    if bytes.starts_with(b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1") {
        let mut file =
            cfb::CompoundFile::open(Cursor::new(bytes)).map_err(|_| SheetError::Invalid)?;
        return ole::workbook(&mut file);
    }
    if bytes.starts_with(b"PK\x03\x04") {
        return xlsx(&bytes);
    }
    let (text, _) = crate::text::decode(&bytes).ok_or(SheetError::Invalid)?;
    if text.contains('\0') {
        return Err(SheetError::Invalid);
    }
    if text.trim_start().starts_with('<') {
        return exported_table(&text);
    }
    if text.trim().is_empty() {
        return Err(SheetError::Empty);
    }
    if text.len() > MAX_TEXT_BYTES {
        return Err(SheetError::Limit);
    }
    Ok(text)
}

#[derive(Default)]
pub(super) struct SheetText {
    text: String,
    has_cells: bool,
}

impl SheetText {
    pub(super) fn sheet(&mut self, name: &str) -> Result<(), SheetError> {
        if self.text.len() + name.len() + 9 > MAX_TEXT_BYTES {
            return Err(SheetError::Limit);
        }
        self.text.push_str("=== ");
        self.text.push_str(name.trim());
        self.text.push_str(" ===\n");
        Ok(())
    }

    pub(super) fn cell(&mut self, row: u16, col: u16, value: &str) -> Result<(), SheetError> {
        self.line(
            &format!("{}{}", ole::column_name(col), u32::from(row) + 1),
            value,
        )
    }

    fn line(&mut self, key: &str, value: &str) -> Result<(), SheetError> {
        if value.is_empty() {
            return Ok(());
        }
        if self.text.len() + key.len() + value.len() + 2 > MAX_TEXT_BYTES {
            return Err(SheetError::Limit);
        }
        self.text.push_str(key);
        self.has_cells = true;
        self.text.push('\t');
        self.text.push_str(value);
        self.text.push('\n');
        Ok(())
    }

    pub(super) fn finish(self) -> Result<String, SheetError> {
        if !self.has_cells {
            return Err(SheetError::Empty);
        }
        Ok(self.text)
    }
}

fn xlsx(bytes: &[u8]) -> Result<String, SheetError> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| SheetError::Invalid)?;
    let mut parts = Vec::new();
    let mut budget = 2 * MAX_PART_BYTES;
    let mut strings = Vec::new();
    let mut names = HashMap::new();
    let mut rels = HashMap::new();
    for i in 0..zip.len() {
        let file = zip.by_index(i).map_err(|_| SheetError::Invalid)?;
        let name = file.name().to_owned();
        if !matches!(
            name.as_str(),
            "xl/sharedStrings.xml" | "xl/workbook.xml" | "xl/_rels/workbook.xml.rels"
        ) && !(name.starts_with("xl/worksheets/") && name.ends_with(".xml"))
        {
            continue;
        }
        let mut xml = String::new();
        let limit = budget.min(MAX_PART_BYTES);
        file.take(limit + 1)
            .read_to_string(&mut xml)
            .map_err(|_| SheetError::Invalid)?;
        if xml.len() as u64 > limit {
            return Err(SheetError::Limit);
        }
        budget -= xml.len() as u64;
        match name.as_str() {
            "xl/sharedStrings.xml" => {
                for part in xml.split("<si>").skip(1) {
                    if strings.len() >= MAX_STRINGS {
                        return Err(SheetError::Limit);
                    }
                    let (value, _) = part.split_once("</si>").ok_or(SheetError::Invalid)?;
                    strings.push(xml_text(value));
                }
            }
            "xl/workbook.xml" => {
                for part in xml.split("<sheet ").skip(1) {
                    if names.len() >= MAX_PARTS {
                        return Err(SheetError::Limit);
                    }
                    let tag = part.split('>').next().unwrap_or_default();
                    names.insert(attr(tag, "r:id").to_owned(), unescape(attr(tag, "name")));
                }
            }
            "xl/_rels/workbook.xml.rels" => {
                for part in xml.split("<Relationship ").skip(1) {
                    if rels.len() >= MAX_PARTS {
                        return Err(SheetError::Limit);
                    }
                    let tag = part.split('>').next().unwrap_or_default();
                    let target = attr(tag, "Target");
                    let path = target
                        .strip_prefix('/')
                        .map_or_else(|| format!("xl/{target}"), str::to_owned);
                    rels.insert(path, attr(tag, "Id").to_owned());
                }
            }
            _ => {
                if parts.len() >= MAX_PARTS {
                    return Err(SheetError::Limit);
                }
                parts.push((name, xml));
            }
        }
    }
    if parts.is_empty() {
        return Err(SheetError::Invalid);
    }
    let mut out = SheetText::default();
    for (name, xml) in parts {
        let label = rels
            .get(&name)
            .and_then(|id| names.get(id))
            .unwrap_or(&name);
        out.sheet(label)?;
        for cell in xml.split("<c ").skip(1) {
            let (head, rest) = cell.split_once('>').ok_or(SheetError::Invalid)?;
            if head.trim_end().ends_with('/') {
                continue;
            }
            let (body, _) = rest.split_once("</c>").ok_or(SheetError::Invalid)?;
            let key = attr(head, "r");
            if attr(head, "t") == "inlineStr" {
                out.line(key, &xml_text(body))?;
            } else if let Some((_, rest)) = body.split_once("<v>") {
                let (value, _) = rest.split_once("</v>").ok_or(SheetError::Invalid)?;
                if value.is_empty() {
                    continue;
                }
                if attr(head, "t") == "s" {
                    let shown = value
                        .trim()
                        .parse::<usize>()
                        .ok()
                        .and_then(|n| strings.get(n))
                        .ok_or(SheetError::Invalid)?;
                    out.line(key, shown)?;
                } else {
                    out.line(key, &unescape(value))?;
                }
            }
        }
    }
    out.finish()
}

fn attr<'a>(tag: &'a str, key: &str) -> &'a str {
    for quote in ['"', '\''] {
        if let Some((_, tail)) = tag.split_once(&format!("{key}={quote}")) {
            return tail.split(quote).next().unwrap_or_default();
        }
    }
    ""
}

fn column_attr(tag: &str, name: &str) -> Result<Option<u16>, SheetError> {
    for part in tag.trim_end_matches('/').split_ascii_whitespace().skip(1) {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        if key.eq_ignore_ascii_case(name) {
            return value
                .trim_matches(['"', '\''])
                .parse()
                .map(Some)
                .map_err(|_| SheetError::Limit);
        }
    }
    Ok(None)
}

fn exported_table(text: &str) -> Result<String, SheetError> {
    let mut out = SheetText::default();
    let mut row = 0u32;
    let mut col = 0u16;
    let mut next_col = 0u16;
    let mut inside = false;
    let mut skip = false;
    let mut value = String::new();
    let mut tab = 0usize;
    let mut worksheet = false;
    for part in text.split('<').skip(1) {
        let Some((tag, content)) = part.split_once('>') else {
            continue;
        };
        let tag = tag.trim();
        let closing = tag.starts_with('/');
        let name = tag
            .trim_start_matches('/')
            .split_ascii_whitespace()
            .next()
            .unwrap_or("")
            .trim_end_matches('/')
            .rsplit(':')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(name.as_str(), "style" | "script") {
            skip = !closing;
            continue;
        }
        if skip {
            continue;
        }
        match (name.as_str(), closing) {
            ("worksheet", false) => {
                worksheet = true;
                row = 0;
                let title = attr(tag, "Name");
                out.sheet(&unescape(title))?;
            }
            ("worksheet", true) => worksheet = false,
            ("table", false) if !worksheet => {
                tab += 1;
                row = 0;
                out.sheet(&format!("Table {tab}"))?;
            }
            ("tr" | "row", false) => {
                row = attr(tag, "ss:Index").parse().unwrap_or(row + 1);
                if row > 1_048_576 {
                    return Err(SheetError::Limit);
                }
                next_col = 0;
                inside = false;
            }
            ("tr" | "row", true) => inside = false,
            ("td" | "th" | "cell", false) => {
                col =
                    column_attr(tag, "ss:Index")?.map_or(next_col, |index| index.saturating_sub(1));
                let span = if name == "cell" {
                    column_attr(tag, "ss:MergeAcross")?
                        .unwrap_or(0)
                        .saturating_add(1)
                } else {
                    column_attr(tag, "colspan")?.unwrap_or(1).max(1)
                };
                next_col = col.saturating_add(span);
                if next_col > 16_384 {
                    return Err(SheetError::Limit);
                }
                inside = !tag.ends_with('/');
                value.clear();
            }
            ("td" | "th" | "cell", true) if inside => {
                out.line(
                    &format!("{}{row}", ole::column_name(col)),
                    &unescape(value.trim()),
                )?;
                inside = false;
            }
            ("br", false) if inside => value.push('\n'),
            _ => {}
        }
        if inside {
            value.push_str(content);
        }
    }
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exported_html_only_reads_cells_in_the_detected_encoding() {
        let html = "<html><style>hidden</style><table><tr><th>进货</th><td>数量<br>合计</td></tr></table><script>ignored()</script></html>";
        let bytes = crate::text::encode(html, crate::text::TextEncoding::Gb18030).unwrap();
        assert_eq!(
            read_spreadsheet(&bytes[..]).unwrap(),
            "=== Table 1 ===\nA1\t进货\nB1\t数量\n合计\n"
        );
    }

    #[test]
    fn exported_xml_preserves_sparse_cells_and_sheet_names() {
        let xml = r#"<Workbook><Worksheet ss:Name="取值规则"><Table><Row ss:Index="9"><Cell ss:Index="5"><Data ss:Type="String">货号 &amp; 条码</Data></Cell></Row></Table></Worksheet></Workbook>"#;
        assert_eq!(
            read_spreadsheet(xml.as_bytes()).unwrap(),
            "=== 取值规则 ===\nE9\t货号 & 条码\n"
        );
        let text =
            crate::text::encode("产品\t价格\r\n", crate::text::TextEncoding::Utf16Le).unwrap();
        assert_eq!(read_spreadsheet(&text[..]).unwrap(), "产品\t价格\r\n");
    }

    #[test]
    fn exported_cells_keep_their_columns_after_horizontal_merges() {
        let html = r#"<table><tr><th COLSPAN=2>进货</th><td colspan="3">数量</td><td>金额</td></tr><tr><td>货号</td></tr></table>"#;
        assert_eq!(
            read_spreadsheet(html.as_bytes()).unwrap(),
            "=== Table 1 ===\nA1\t进货\nC1\t数量\nF1\t金额\nA2\t货号\n"
        );
        let xml = r#"<Worksheet ss:Name="明细"><Table><Row><Cell ss:Index="3" ss:MergeAcross="2"/><Cell ss:MergeAcross="1"><Data>单位</Data></Cell><Cell><Data>价格</Data></Cell></Row></Table></Worksheet>"#;
        assert_eq!(
            read_spreadsheet(xml.as_bytes()).unwrap(),
            "=== 明细 ===\nF1\t单位\nH1\t价格\n"
        );
        assert_eq!(
            read_spreadsheet(&b"<Row><Cell ss:Index='16384' ss:MergeAcross='1'/></Row>"[..]),
            Err(SheetError::Limit)
        );
    }

    #[test]
    fn invalid_empty_encrypted_and_overlarge_inputs_return_distinct_failures() {
        assert_eq!(
            read_spreadsheet(&b"bad\0sheet"[..]),
            Err(SheetError::Invalid)
        );
        assert_eq!(
            read_spreadsheet(&b"<table></table>"[..]),
            Err(SheetError::Empty)
        );
        let bytes = Cursor::new(Vec::<u8>::new());
        let mut file = cfb::CompoundFile::create(bytes).unwrap();
        file.create_stream("EncryptedPackage").unwrap();
        let data = file.into_inner().into_inner();
        assert_eq!(read_spreadsheet(&data[..]), Err(SheetError::Encrypted));
        let mut output = SheetText::default();
        assert_eq!(
            output.cell(0, 0, &"x".repeat(MAX_TEXT_BYTES)),
            Err(SheetError::Limit)
        );
        assert!(output.text.is_empty());
    }
}
