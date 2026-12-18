//! A PDF with no text layer is almost always a scan: its pages are images
//! embedded in the file. The ones stored as JPEG (a DCTDecode stream) can
//! be handed to the model as-is, which reads the page — that is the OCR.
//! Other encodings (JBIG2, fax) are left alone rather than half-decoded.

use std::path::Path;

use super::ExtractedImage;

/// The most page images one read attaches: a scanned contract runs a few
/// pages; beyond that the model should be pointed at a window instead.
const MAX_PAGES: usize = 8;

/// As much as one attached page may weigh, matching the image-read limit.
const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

/// The embedded JPEG images of every page, in page order, capped. A PDF
/// that cannot be parsed, or whose pages are encoded another way, simply
/// yields none — the caller then reports no text was found.
pub fn page_images(path: &Path) -> Vec<ExtractedImage> {
    let Ok(document) = lopdf::Document::load(path) else {
        return Vec::new();
    };
    let mut images = Vec::new();
    for (_, page_id) in document.get_pages() {
        if images.len() >= MAX_PAGES {
            break;
        }
        let Ok(page_images) = document.get_page_images(page_id) else {
            continue;
        };
        for image in page_images {
            let jpeg = image
                .filters
                .as_deref()
                .is_some_and(|filters| filters.iter().any(|f| f == "DCTDecode"));
            if !jpeg || image.content.len() > MAX_IMAGE_BYTES {
                continue;
            }
            images.push(ExtractedImage {
                media_type: "image/jpeg",
                bytes: image.content.to_vec(),
            });
            if images.len() >= MAX_PAGES {
                break;
            }
        }
    }
    images
}
