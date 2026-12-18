import { createHmac, timingSafeEqual } from "node:crypto";

const SKEW_MS = 60 * 60 * 1000;

function hmac(secret: string, data: string): string {
  return createHmac("sha256", secret).update(data, "utf8").digest("base64");
}

/** Interactive-card callback signature: HMAC-SHA256 of the timestamp, keyed by the route's apiSecret. */
export function dingtalkCardSignature(secret: string, timestamp: string): string {
  return hmac(secret, timestamp);
}

/** Robot message callback signature: HMAC-SHA256 of `timestamp\nappSecret`, keyed by the app secret. */
export function dingtalkRobotSignature(secret: string, timestamp: string): string {
  return hmac(secret, `${timestamp}\n${secret}`);
}

/** Constant-time comparison for the base64 signature strings; malformed input never throws. */
export function verifyDingTalkSignature(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** DingTalk robot callbacks are valid for one hour; hold card callbacks to the same freshness. */
export function freshDingTalkTimestamp(timestamp: string, now: number): boolean {
  if (!/^\d{10,16}$/.test(timestamp)) return false;
  const value = Number(timestamp);
  return Number.isSafeInteger(value) && Math.abs(now - value) <= SKEW_MS;
}
