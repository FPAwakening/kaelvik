import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Signs policy bundles with the organization's Ed25519 key. Desktops hold only the public half. */
export class Signer {
  readonly #key: KeyObject;

  private constructor(key: KeyObject) {
    this.#key = key;
  }

  /** Loads the key from `dataDir`, creating it on first start. Without a directory the key lasts only as long as the process. */
  static async open(dataDir: string | undefined): Promise<Signer> {
    if (dataDir === undefined) {
      return new Signer(generateKeyPairSync("ed25519").privateKey);
    }
    const path = join(dataDir, "policy-signing.pem");
    try {
      return new Signer(createPrivateKey(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    await mkdir(dataDir, { recursive: true });
    // "wx": never replace a key that appeared in the meantime; desktops already trust it.
    await writeFile(path, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
      flag: "wx",
    });
    return new Signer(privateKey);
  }

  /** The public key as 64 hexadecimal characters, the form desktops are configured with. */
  get publicKey(): string {
    const jwk = createPublicKey(this.#key).export({ format: "jwk" });
    return Buffer.from(jwk.x ?? "", "base64url").toString("hex");
  }

  /** A short form of the public key people can read out and compare: the start of its SHA-256, in groups. */
  get fingerprint(): string {
    return keyFingerprint(this.publicKey);
  }

  /** The signature over the exact bytes of `text`, in hexadecimal. */
  sign(text: string): string {
    return sign(null, Buffer.from(text, "utf8"), this.#key).toString("hex");
  }
}

/** The first 16 bytes of the SHA-256 of a hexadecimal key, as eight groups of four upper-case characters. */
export function keyFingerprint(hex: string): string {
  const digest = createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex").slice(0, 32);
  return (digest.toUpperCase().match(/.{4}/g) ?? []).join("-");
}
