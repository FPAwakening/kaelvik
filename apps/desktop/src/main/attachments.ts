import { execFile } from "node:child_process";
import {
  IMAGE_TYPES,
  MAX_ATTACHMENTS,
  MAX_FILE_CHARS,
  MAX_IMAGE_BYTES,
  MAX_SPREADSHEET_BYTES,
} from "../attachment-limits.js";
import type { Attachment, SpreadsheetResult } from "../shared.js";

export async function extractSpreadsheet(
  binary: string,
  bytes: unknown,
): Promise<SpreadsheetResult> {
  if (!(bytes instanceof ArrayBuffer)) return { error: "invalid" };
  if (bytes.byteLength > MAX_SPREADSHEET_BYTES) return { error: "limit" };
  return new Promise((resolve) => {
    const child = execFile(
      binary,
      ["--extract-spreadsheet"],
      { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (error, text) => {
        if (!error) return resolve({ text });
        const reason =
          error.code === 3
            ? "limit"
            : error.code === 4
              ? "encrypted"
              : error.code === 5
                ? "empty"
                : "invalid";
        resolve({ error: reason });
      },
    );
    child.stdin?.on("error", () => resolve({ error: "invalid" }));
    child.stdin?.end(Buffer.from(bytes));
  });
}

/** Keeps only attachments of a shape and size that may be sent; what the interface hands over is not trusted. */
export function attachmentsFrom(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  const kept: Attachment[] = [];
  for (const item of value.slice(0, MAX_ATTACHMENTS) as Partial<Record<string, unknown>>[]) {
    const name =
      typeof item?.name === "string" ? item.name.replace(/["<>\n]/g, "_").slice(0, 120) : "";
    if (
      item?.kind === "image" &&
      typeof item.data === "string" &&
      typeof item.mediaType === "string" &&
      IMAGE_TYPES.includes(item.mediaType) &&
      item.data.length <= MAX_IMAGE_BYTES * 1.4 &&
      /^[A-Za-z0-9+/=]+$/.test(item.data)
    ) {
      kept.push({ kind: "image", name, mediaType: item.mediaType, data: item.data });
    } else if (item?.kind === "file" && typeof item.text === "string") {
      kept.push({ kind: "file", name, text: item.text.slice(0, MAX_FILE_CHARS) });
    }
  }
  return kept;
}
