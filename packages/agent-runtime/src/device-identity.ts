/**
 * Device identity as proof of possession (ADR 0024). A device is an Ed25519
 * keypair; its key is the fingerprint of the public key, so "the key and the
 * public key do not match" is impossible by construction. Sign-in proves
 * possession by signing the device code: replaying the proof against another
 * sign-in names a different code and never verifies.
 *
 * The encodings here are plain base64url text so they survive JSON, files and
 * URLs without any framing of their own.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";

export interface DeviceIdentity {
  /** The device key every server row and session binding already uses. */
  key: string;
  /** The public key, base64url of its raw 32 bytes. */
  publicKey: string;
  /** The private key, base64url of its raw 32-byte seed. Only ever on the device. */
  secretKey: string;
}

const raw = (input: string): Buffer => Buffer.from(input, "base64url");

/** The PKCS8 wrapper a raw 32-byte Ed25519 seed needs to become a key object. */
const privateKeyFrom = (seed: Buffer): ReturnType<typeof createPrivateKey> =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });

const publicKeyFrom = (secret: Buffer): Buffer => {
  const publicKey = createPublicKey(privateKeyFrom(secret));
  return Buffer.from((publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url");
};

/** The device key for a raw public key: a truncated sha256 in base64url. */
export function deviceKeyFor(publicKey: string): string {
  return createHash("sha256").update(raw(publicKey)).digest("base64url").slice(0, 32);
}

/** A fresh device identity. The secret must never leave the machine it was made on. */
export function createDeviceIdentity(): DeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicRaw = Buffer.from(
    (publicKey.export({ format: "jwk" }) as { x: string }).x,
    "base64url",
  );
  const secretRaw = Buffer.from(
    (privateKey.export({ format: "jwk" }) as { d: string }).d,
    "base64url",
  );
  const pub = publicRaw.toString("base64url");
  return {
    key: deviceKeyFor(pub),
    publicKey: pub,
    secretKey: secretRaw.toString("base64url"),
  };
}

/** Reads a stored identity back; answers undefined when anything is wrong with it. */
export function readDeviceIdentity(saved: unknown): DeviceIdentity | undefined {
  if (typeof saved !== "object" || saved === null) return undefined;
  const { publicKey, secretKey } = saved as { publicKey?: unknown; secretKey?: unknown };
  if (typeof publicKey !== "string" || typeof secretKey !== "string") return undefined;
  try {
    const pub = raw(publicKey);
    const secret = raw(secretKey);
    if (pub.length !== 32 || secret.length !== 32) return undefined;
    if (!publicKeyFrom(secret).equals(pub)) return undefined;
    return { key: deviceKeyFor(publicKey), publicKey, secretKey };
  } catch {
    return undefined;
  }
}

/** The proof a device makes of holding the secret behind its key, over `challenge`. */
export function signDeviceChallenge(identity: DeviceIdentity, challenge: string): string {
  const key = privateKeyFrom(raw(identity.secretKey));
  return sign(null, Buffer.from(challenge, "utf8"), key).toString("base64url");
}

/** What the control plane checks: the signature, over `challenge`, by the key `deviceKey` names. */
export function verifyDeviceChallenge(
  deviceKey: string,
  publicKey: string,
  challenge: string,
  signature: string,
): boolean {
  try {
    if (deviceKeyFor(publicKey) !== deviceKey) return false;
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw(publicKey).toString("base64url") },
      format: "jwk",
    });
    return verify(null, Buffer.from(challenge, "utf8"), key, raw(signature));
  } catch {
    return false;
  }
}
