import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * The WeCom callback cryptography, self-contained (ADR 0016). The scheme is
 * the one the official documentation specifies: the 43-character
 * EncodingAESKey base64-decodes to the 32-byte AES key, CBC mode with the
 * first 16 bytes of the key as IV, PKCS#7 padding. A message envelope is 16
 * random bytes, a 4-byte big-endian length, the message, and the receive id.
 */
export class WeComCrypto {
  readonly #token: string;
  readonly #key: Buffer;
  readonly #iv: Buffer;
  readonly #receiveId: string;

  constructor(token: string, encodingAesKey: string, receiveId: string) {
    if (!/^[a-zA-Z0-9]{43}$/.test(encodingAesKey)) {
      throw new Error("EncodingAESKey must be 43 characters of a-z A-Z 0-9");
    }
    this.#token = token;
    this.#key = Buffer.from(`${encodingAesKey}=`, "base64");
    this.#iv = this.#key.subarray(0, 16);
    this.#receiveId = receiveId;
  }

  /** sha1 of the four parts sorted, the proof a callback is really WeCom's. */
  signature(timestamp: string, nonce: string, encrypt: string): string {
    const parts = [this.#token, timestamp, nonce, encrypt].sort().join("");
    return createHash("sha1").update(parts).digest("hex");
  }

  /** True when the query's msg_signature matches. */
  verify(timestamp: string, nonce: string, encrypt: string, msgSignature: string): boolean {
    return this.signature(timestamp, nonce, encrypt) === msgSignature;
  }

  /** Decrypts one base64'd message body; throws on any structural problem. */
  decrypt(encrypt: string): string {
    const decipher = createDecipheriv("aes-256-cbc", this.#key, this.#iv);
    decipher.setAutoPadding(true);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(encrypt, "base64")),
      decipher.final(),
    ]);
    if (plain.length < 20) throw new Error("decrypted body too short");
    const length = plain.readUInt32BE(16);
    const message = plain.subarray(20, 20 + length);
    const receiveId = plain.subarray(20 + length).toString("utf8");
    if (receiveId !== this.#receiveId) throw new Error("receive id mismatch");
    return message.toString("utf8");
  }

  /** Encrypts one plain message into the base64 envelope shape. */
  encrypt(message: string): string {
    const body = Buffer.concat([
      randomBytes(16),
      (() => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(Buffer.byteLength(message));
        return length;
      })(),
      Buffer.from(message, "utf8"),
      Buffer.from(this.#receiveId, "utf8"),
    ]);
    const cipher = createCipheriv("aes-256-cbc", this.#key, this.#iv);
    return Buffer.concat([cipher.update(body), cipher.final()]).toString("base64");
  }
}

/** Reads one flat CDATA or plain element out of the simple XML WeCom uses; no general parser needed. */
export function xmlField(xml: string, name: string): string | undefined {
  const open = `<${name}>`;
  const close = `</${name}>`;
  const start = xml.indexOf(open);
  if (start === -1) return undefined;
  const end = xml.indexOf(close, start);
  if (end === -1) return undefined;
  let inner = xml.slice(start + open.length, end);
  if (inner.startsWith("<![CDATA[") && inner.endsWith("]]>")) {
    inner = inner.slice("<![CDATA[".length, inner.length - "]]>".length);
  }
  return inner;
}
