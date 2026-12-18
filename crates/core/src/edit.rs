//! Line-addressed editing. A reader is shown numbered lines and a tag naming
//! the exact file version; an edit must quote that tag, which proves it was
//! made against the content that is actually on disk.

/// Identifies one exact version of a file's content. FNV-1a: it must come out
/// the same on every build, because saved snapshots rely on it.
pub fn tag(content: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in content.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x00000100000001b3);
    }
    format!("{:08x}", ((hash >> 32) as u32) ^ (hash as u32))
}

/// The line-ending style a text shows: the dominant marker wins.
pub(crate) fn ending_of(text: &str) -> &str {
    let crlf = text.matches("\r\n").count();
    let bare_lf = text.matches('\n').count() - crlf;
    if crlf > bare_lf {
        "\r\n"
    } else {
        "\n"
    }
}

/// Re-express a piece the model wrote (usually with `\n`) in the file's own
/// line-ending style, so a CRLF file neither fails to match nor gains LF lines.
pub(crate) fn in_ending(text: &str, ending: &str) -> String {
    let unified = text.replace("\r\n", "\n");
    if ending == "\n" {
        unified
    } else {
        unified.replace('\n', "\r\n")
    }
}

/// The tag line a reader is shown first: names the file and its version.
pub fn header(relative: &str, content: &str) -> String {
    format!("[{relative}#{}]", tag(content))
}

/// Numbered lines `first..first + count` of the content, 1-based.
pub fn numbered(content: &str, first: usize, count: usize) -> String {
    let mut output = String::new();
    for (index, line) in content
        .lines()
        .enumerate()
        .skip(first.saturating_sub(1))
        .take(count)
    {
        output.push_str(&format!(
            "{}: {line}
",
            index + 1
        ));
    }
    output
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineEdit {
    /// First line replaced, 1-based.
    pub start: usize,
    /// Last line replaced, inclusive. `start - 1` inserts before `start` without replacing anything.
    pub end: usize,
    /// Replacement text; empty deletes the range.
    pub content: String,
}

/// One edit inside a batch: addressed by line, or anchored on the text itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileEdit {
    Lines(LineEdit),
    /// Replace the text `search` with `replace`. Without `all` the search text
    /// must appear exactly once in the file as it stands when this edit runs,
    /// which is how an anchor cannot land in the wrong place.
    Match {
        search: String,
        replace: String,
        all: bool,
    },
}

/// Applies the edits to `original`, keeping its line-ending style and whether
/// it ended with a newline. All line numbers refer to the original content.
pub fn apply(original: &str, edits: &[LineEdit]) -> Result<String, String> {
    if edits.is_empty() {
        return Err("no edits were given".into());
    }
    let ending = ending_of(original);
    let mut lines: Vec<String> = original.lines().map(str::to_owned).collect();
    let total = lines.len();

    let mut ordered: Vec<&LineEdit> = edits.iter().collect();
    ordered.sort_by_key(|edit| (edit.start, edit.end));
    let mut previous_end = 0;
    for edit in &ordered {
        if edit.start == 0 || edit.start > total + 1 {
            return Err(format!(
                "line {} is outside the file, which has {total} lines",
                edit.start
            ));
        }
        if edit.end + 1 < edit.start || edit.end > total {
            return Err(format!(
                "range {}-{} is not valid in a file of {total} lines",
                edit.start, edit.end
            ));
        }
        if edit.start <= previous_end {
            return Err(format!(
                "the edit at line {} overlaps an earlier one",
                edit.start
            ));
        }
        previous_end = edit.end.max(edit.start - 1).max(previous_end);
        if edit.end + 1 == edit.start {
            // Two insertions at the same line would have no defined order.
            previous_end = previous_end.max(edit.start - 1);
        }
    }

    // Bottom-up, so earlier line numbers stay valid while later ranges change length.
    for edit in ordered.iter().rev() {
        let replacement: Vec<String> = edit.content.lines().map(str::to_owned).collect();
        lines.splice(edit.start - 1..edit.end, replacement);
    }

    let mut result = lines.join(ending);
    if (original.ends_with('\n') || original.is_empty()) && !result.is_empty() {
        result.push_str(ending);
    }
    Ok(result)
}

/// Applies the edits in the order given, each against the text the previous
/// one left. A line-addressed edit inside such a batch refers to the text as
/// it stands when it runs; batches of only line edits keep the read-version
/// numbering and are better sent through `apply`.
pub fn apply_ordered(original: &str, edits: &[FileEdit]) -> Result<String, String> {
    let mut text = original.to_owned();
    for (at, edit) in edits.iter().enumerate() {
        text = match edit {
            FileEdit::Lines(one) => apply(&text, std::slice::from_ref(one))
                .map_err(|error| format!("edit {}: {error}", at + 1))?,
            FileEdit::Match {
                search,
                replace,
                all,
            } => {
                let search = in_ending(search, ending_of(&text));
                let replace = in_ending(replace, ending_of(&text));
                if search.is_empty() {
                    return Err(format!("edit {}: the search text is empty", at + 1));
                }
                let found = text.matches(search.as_str()).count();
                if found == 0 {
                    return Err(format!(
                        "edit {}: the search text does not appear in the file",
                        at + 1
                    ));
                }
                if found > 1 && !*all {
                    return Err(format!(
                        "edit {}: the search text appears {found} times; include more surrounding lines so it is unique, or set all to replace every occurrence",
                        at + 1
                    ));
                }
                text.replace(search.as_str(), &replace)
            }
        };
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(start: usize, end: usize, content: &str) -> LineEdit {
        LineEdit {
            start,
            end,
            content: content.into(),
        }
    }

    #[test]
    fn tags_differ_for_different_content_and_are_stable() {
        assert_eq!(tag("a\n"), tag("a\n"));
        assert_ne!(tag("a\n"), tag("b\n"));
        assert_eq!(tag("a\n").len(), 8);
    }

    #[test]
    fn numbers_the_requested_window() {
        assert_eq!(numbered("a\nb\nc\n", 2, 5), "2: b\n3: c\n");
        assert_eq!(numbered("a\nb\nc\n", 1, 1), "1: a\n");
    }

    #[test]
    fn replaces_inserts_and_deletes_by_original_line_numbers() {
        let original = "one\ntwo\nthree\nfour\n";
        let edits = [
            edit(2, 2, "TWO\n2.5"),
            edit(4, 3, "before four"),
            edit(1, 1, ""),
        ];
        assert_eq!(
            apply(original, &edits).unwrap(),
            "TWO\n2.5\nthree\nbefore four\nfour\n"
        );
    }

    #[test]
    fn appends_after_the_last_line() {
        assert_eq!(apply("a\nb\n", &[edit(3, 2, "c")]).unwrap(), "a\nb\nc\n");
    }

    #[test]
    fn keeps_line_endings_and_a_missing_final_newline() {
        assert_eq!(
            apply("a\r\nb\r\n", &[edit(2, 2, "B")]).unwrap(),
            "a\r\nB\r\n"
        );
        assert_eq!(apply("a\nb", &[edit(1, 1, "A")]).unwrap(), "A\nb");
    }

    #[test]
    fn refuses_ranges_that_are_outside_reversed_or_overlapping() {
        let original = "a\nb\nc\n";
        assert!(apply(original, &[edit(0, 1, "x")]).is_err());
        assert!(apply(original, &[edit(5, 5, "x")]).is_err());
        assert!(apply(original, &[edit(3, 1, "x")]).is_err());
        assert!(apply(original, &[edit(1, 2, "x"), edit(2, 3, "y")]).is_err());
        assert!(apply(original, &[]).is_err());
    }

    #[test]
    fn anchored_edits_match_and_keep_crlf_endings() {
        // The model writes \n whether or not the file is CRLF; both directions normalize.
        let anchored = FileEdit::Match {
            search: "a\nb".into(),
            replace: "x\ny".into(),
            all: false,
        };
        assert_eq!(
            apply_ordered("a\r\nb\r\n", &[anchored]).unwrap(),
            "x\r\ny\r\n"
        );
        let keep_lf = FileEdit::Match {
            search: "a\r\nb".into(),
            replace: "x".into(),
            all: false,
        };
        assert_eq!(apply_ordered("a\nb\n", &[keep_lf]).unwrap(), "x\n");
    }
}
