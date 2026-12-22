import { MAX_FILE_CHARS, MAX_SPREADSHEET_BYTES } from "../../attachment-limits.js";
import type { Attachment, SpreadsheetResult } from "../../shared.js";

export const PAGE_BYTES = 32 * 1024;
const SEARCH_BYTES = 512 * 1024;

export function isSpreadsheet(file: File): boolean {
  return /\.xlsx?$/i.test(file.name);
}

export async function spreadsheetSource(
  file: File,
  extract: (data: ArrayBuffer) => Promise<SpreadsheetResult>,
): Promise<File | Exclude<SpreadsheetResult, { text: string }>> {
  if (file.size > MAX_SPREADSHEET_BYTES) return { error: "limit" };
  const result = await extract(await file.arrayBuffer());
  if ("error" in result) return result;
  return new File([result.text], file.name, { type: "text/plain" });
}

export interface Excerpt {
  file: File;
  encoding: Encoding;
  start: number;
  end: number;
  text: string;
  /** Index of the matched text in the decoded preview, if any. */
  match?: { at: number; next: number; index: number; value: string };
}

// A File is a capability granted by a drop or picker. Keep it only while its
// draft chip is alive, never on an object passed to IPC or conversation storage.
export const excerpts = new WeakMap<Attachment, Excerpt>();

export function excerptAttachment(name: string, part: Excerpt): Attachment {
  const item: Attachment = {
    kind: "file",
    name,
    text: `[Partial ${isSpreadsheet(part.file) ? "spreadsheet text" : "file"}: bytes ${part.start + 1}-${part.end} of ${part.file.size}]\n${part.text}`,
  };
  excerpts.set(item, part);
  return item;
}

async function bytes(file: File, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

export const encodings = {
  "utf-8": "UTF-8",
  gb18030: "GBK / GB18030",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
} as const;
export type Encoding = keyof typeof encodings;

function continuation(b = 0): boolean {
  return (b & 0xc0) === 0x80;
}

/** A partial sample may end inside a valid UTF-8 character. */
function validUtf8(data: Uint8Array, partial: boolean): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: partial });
    return true;
  } catch {
    return false;
  }
}

async function detect(file: File, head: Uint8Array): Promise<Encoding> {
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return "utf-8";
  if (!validUtf8(head, head.length < file.size)) return "gb18030";
  // Timestamps or an English header can occupy the entire first sample.
  if (head.length < file.size && !head.some((b) => b >= 128)) {
    for (const end of [file.size, Math.floor(file.size / 2)]) {
      const sample = await bytes(file, end - PAGE_BYTES - 3, end);
      let first = 0;
      while (first < 3 && continuation(sample[first])) first++;
      const rest = sample.subarray(first);
      if (!validUtf8(rest, end < file.size)) return "gb18030";
      if (rest.some((b) => b >= 128)) break;
    }
  }
  return "utf-8";
}

/** Next GB18030 character from a known boundary. GBK uses the one- and
 * two-byte subset; the second byte of a four-byte character is a digit. */
function gbNext(data: Uint8Array, at: number): number {
  const lead = data[at] ?? 0;
  const second = data[at + 1] ?? 0;
  if (lead < 0x81 || lead > 0xfe) return at + 1;
  if (second >= 0x30 && second <= 0x39) return at + 4;
  return at + (second >= 0x40 && second !== 0x7f && second <= 0xfe ? 2 : 1);
}

/** Move a byte cut forward to a character boundary. For UTF-16 keep the
 * surrogate pair together; for GB18030 never treat an ASCII trail as text. */
function boundary(data: Uint8Array, cut: number, encoding: Encoding, anchor = 0): number {
  if (cut >= data.length) return data.length;
  if (encoding === "gb18030") {
    while (anchor < cut) anchor = gbNext(data, anchor);
    return Math.min(anchor, data.length);
  }
  if (encoding === "utf-8") {
    while (continuation(data[cut])) cut++;
    return cut;
  }
  cut += cut % 2;
  const high = data[cut + (encoding === "utf-16le" ? 1 : 0)] ?? 0;
  if (high >= 0xdc && high <= 0xdf) cut += 2;
  return Math.min(cut, data.length);
}

/** Unlike UTF-8, the first byte of a GBK character may also be a trail.
 * Resync on a nearby separator (space, newline, etc.) or the known right
 * boundary of a long unbroken run, without reading the entire file. */
function gbStart(data: Uint8Array, cut: number, known: number): number {
  if (!cut) return 0;
  for (let i = cut - 1; i >= 0; i--) {
    const b = data[i] ?? 0;
    if (b < 0x30 || (b > 0x39 && b < 0x40) || b === 0x7f) {
      return boundary(data, cut, "gb18030", i + 1);
    }
  }
  for (let i = cut; i < cut + 4; i++) {
    let pos = i;
    while (pos < known) pos = gbNext(data, pos);
    if (pos === known) return i;
  }
  return cut;
}

export async function readPage(
  file: File,
  offset: number,
  encoding: Encoding = "utf-8",
  options: { aligned?: boolean; hit?: { at: number; value: string; next: number } } = {},
): Promise<Excerpt | null> {
  const { aligned, hit } = options;
  const base = Math.max(0, offset);
  // A forward page starts at the exact byte where the previous one ended.
  const origin = aligned
    ? base
    : encoding === "gb18030"
      ? Math.max(0, base - 1024)
      : base - (base % 2);
  const data = await bytes(file, origin, base + PAGE_BYTES + 3);
  const cut = base - origin;
  const limit = Math.min(data.length, cut + PAGE_BYTES);
  const first =
    encoding === "gb18030" && origin > 0
      ? gbStart(data, cut, hit ? hit.at - origin : limit)
      : boundary(data, cut, encoding);
  const last = boundary(data, limit, encoding, first);
  const decoder = new TextDecoder(encoding, { ignoreBOM: origin + first !== 0 });
  const text = decoder.decode(data.subarray(first, last));
  if (text.includes("\0")) return null;
  const part: Excerpt = { file, encoding, start: origin + first, end: origin + last, text };
  if (hit) {
    const index = decoder.decode(data.subarray(first, hit.at - origin)).length;
    part.match = { ...hit, index };
  }
  return part;
}

export async function openText(file: File): Promise<string | Excerpt | null> {
  // Even a four-byte GB18030 character can map to one UTF-16 code unit.
  const couldFit = file.size <= MAX_FILE_CHARS * 4 + 3;
  const data = await bytes(file, 0, couldFit ? file.size : 8192);
  const encoding = await detect(file, data);
  const text = new TextDecoder(encoding).decode(data);
  if (text.includes("\0")) return null;
  if (couldFit && text.length <= MAX_FILE_CHARS) return text;
  const log = /\.log(?:\.\d+)?$/i.test(file.name);
  return readPage(file, log ? file.size - PAGE_BYTES : 0, encoding);
}

/** Locate a decoded match in the original bytes. A streaming decoder leaves
 * incomplete characters pending, so the first prefix of length n ends on a
 * character boundary. This only runs on a hit, never for unsuccessful blocks. */
function byteOffset(data: Uint8Array, encoding: Encoding, index: number): number {
  let lo = 0;
  let hi = data.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const decoder = new TextDecoder(encoding, { ignoreBOM: true });
    if (decoder.decode(data.subarray(0, mid), { stream: true }).length < index) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Search decoded text so GBK trail bytes cannot match ASCII keywords.
 * Overlap by up to four bytes per code unit for matches crossing a block. */
export async function findText(
  file: File,
  value: string,
  from: number,
  signal: AbortSignal,
  encoding: Encoding = "utf-8",
): Promise<Excerpt | null> {
  if (!value || value.length > 256) return null;
  let offset = from;
  while (offset < file.size) {
    signal.throwIfAborted();
    const data = await bytes(file, offset, offset + SEARCH_BYTES + value.length * 4 + 3);
    signal.throwIfAborted();
    const decoder = new TextDecoder(encoding, { ignoreBOM: true });
    const index = decoder.decode(data, { stream: offset + data.length < file.size }).indexOf(value);
    if (index >= 0) {
      const local = byteOffset(data, encoding, index);
      const at = offset + local;
      const next = offset + boundary(data, local + 1, encoding, local);
      const start = Math.min(at - PAGE_BYTES / 2, file.size - PAGE_BYTES);
      return readPage(file, start, encoding, { hit: { at, value, next } });
    }
    offset += boundary(data, SEARCH_BYTES, encoding);
  }
  return null;
}
