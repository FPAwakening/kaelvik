import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

/** One hour, the same freshness the DingTalk channel holds its callbacks to. */
const SKEW_MS = 60 * 60 * 1000;

/**
 * The signature over a callback, per the platform's documentation: the
 * lowercase hex of SHA-256 over `timestamp`, `nonce` and the encrypt key as
 * UTF-8, followed by the raw request body exactly as it arrived.
 */
export function feishuSignature(
  encryptKey: string,
  timestamp: string,
  nonce: string,
  rawBody: Buffer,
): string {
  const head = Buffer.from(`${timestamp}${nonce}${encryptKey}`, "utf8");
  return createHash("sha256")
    .update(Buffer.concat([head, rawBody]))
    .digest("hex");
}

/** Constant-time comparison of the hex signature strings; malformed input never throws. */
export function verifyFeishuSignature(given: string | undefined, expected: string): boolean {
  if (given === undefined || !/^[0-9a-f]{64}$/i.test(given)) return false;
  const a = Buffer.from(given.toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A signed timestamp is fresh for one hour; beyond that the push is a replay, not a delivery. */
export function freshFeishuTimestamp(timestamp: string, now: number): boolean {
  if (!/^\d{9,13}$/.test(timestamp)) return false;
  const value = Number(timestamp) * (timestamp.length <= 10 ? 1000 : 1);
  return Number.isSafeInteger(value) && Math.abs(now - value) <= SKEW_MS;
}

/**
 * Opens an encrypted callback body: base64 over IV (first 16 bytes) followed
 * by AES-256-CBC ciphertext, keyed by the SHA-256 of the encrypt key. Returns
 * undefined for anything that does not decrypt to JSON text — a body encrypted
 * with another key never does.
 */
export function decryptFeishuEvent(encryptKey: string, encrypted: string): string | undefined {
  let packed: Buffer;
  try {
    packed = Buffer.from(encrypted, "base64");
  } catch {
    return undefined;
  }
  if (packed.length < 32 || packed.length % 16 !== 0) return undefined;
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = packed.subarray(0, 16);
  try {
    const cipher = createDecipheriv("aes-256-cbc", key, iv);
    const plain = Buffer.concat([cipher.update(packed.subarray(16)), cipher.final()]);
    const text = plain.toString("utf8");
    JSON.parse(text);
    return text;
  } catch {
    return undefined;
  }
}
