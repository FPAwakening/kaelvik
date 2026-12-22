/** The main process also enforces these bounds on untrusted IPC input. */
export const MAX_FILE_CHARS = 200_000;
export const MAX_SPREADSHEET_BYTES = 64 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 12;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
