import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { et } from "./text.js";

/**
 * JSON with object keys sorted at every level and no insignificant space:
 * the bytes a signature is made over, whatever order a publisher wrote.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("not a finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// DER prefixes that turn a raw 32-byte Ed25519 key into the forms node:crypto reads.
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

function publicKey(hex: string) {
  return createPublicKey({
    key: Buffer.concat([SPKI, Buffer.from(hex, "hex")]),
    format: "der",
    type: "spki",
  });
}

/** What the signature of a manifest covers: everything but the signature itself. */
export function signedBytes(manifest: Record<string, unknown>): Buffer {
  const { signature: _signature, ...rest } = manifest;
  return Buffer.from(canonicalJson(rest), "utf8");
}

/** A fresh publisher key pair, both halves as 64 hexadecimal characters. */
export function generateSigningKey(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync("ed25519");
  const raw = pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(PKCS8.length);
  const pub = pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI.length);
  return {
    publicKey: Buffer.from(pub).toString("hex"),
    privateKey: Buffer.from(raw).toString("hex"),
  };
}

/** The public half of a private key given as 64 hexadecimal characters. */
export function publicKeyOf(privateKeyHex: string): string {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(privateKeyHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  return Buffer.from(
    createPublicKey(key).export({ format: "der", type: "spki" }).subarray(SPKI.length),
  ).toString("hex");
}

/** Signs a manifest in place of any earlier signature. */
export function signManifest<T extends Record<string, unknown>>(
  manifest: T,
  keyId: string,
  privateKeyHex: string,
): T & { signature: { algorithm: "ed25519"; keyId: string; value: string } } {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(privateKeyHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const value = sign(null, signedBytes(manifest), key).toString("hex");
  return { ...manifest, signature: { algorithm: "ed25519", keyId, value } };
}

/**
 * Whether the manifest's signature was made by the key it names, among the
 * keys trusted for its market. Returns the reason when it was not.
 */
export function verifyManifest(
  manifest: Record<string, unknown>,
  trusted: Readonly<Record<string, string>>,
): string | undefined {
  const signature = manifest.signature as
    | { algorithm?: unknown; keyId?: unknown; value?: unknown }
    | undefined;
  if (signature === undefined || signature.algorithm !== "ed25519")
    return et("ext.err.noSignature");
  if (typeof signature.keyId !== "string" || typeof signature.value !== "string")
    return et("ext.err.signatureIncomplete");
  const key = Object.hasOwn(trusted, signature.keyId) ? trusted[signature.keyId] : undefined;
  if (key === undefined) return et("ext.err.untrustedKey", { keyId: signature.keyId });
  try {
    if (verify(null, signedBytes(manifest), publicKey(key), Buffer.from(signature.value, "hex"))) {
      return undefined;
    }
  } catch {
    // A malformed key or signature is simply not a valid one.
  }
  return et("ext.err.badSignature");
}
