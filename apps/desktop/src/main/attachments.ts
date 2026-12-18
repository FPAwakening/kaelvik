import type { Attachment } from "../shared.js";

export const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_CHARS = 200_000;

/** Keeps only attachments of a shape and size that may be sent; what the interface hands over is not trusted. */
export function attachmentsFrom(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  const kept: Attachment[] = [];
  for (const item of value.slice(0, 12) as Partial<Record<string, unknown>>[]) {
    const name =
      typeof item?.name === "string" ? item.name.replace(/["<>\n]/g, "_").slice(0, 120) : "";
    if (
      item?.kind === "image" &&
      typeof item.data === "string" &&
      typeof item.mediaType === "string" &&
      Object.values(IMAGE_TYPES).includes(item.mediaType) &&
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
