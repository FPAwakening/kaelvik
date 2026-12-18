import { describe, expect, it } from "vitest";
import {
  createDeviceIdentity,
  deviceKeyFor,
  readDeviceIdentity,
  signDeviceChallenge,
  verifyDeviceChallenge,
} from "./device-identity.js";

describe("device identity", () => {
  it("derives the key from the public key, so the two cannot disagree", () => {
    const identity = createDeviceIdentity();
    expect(identity.key).toBe(deviceKeyFor(identity.publicKey));
    expect(identity.key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // another device is another key
    expect(createDeviceIdentity().key).not.toBe(identity.key);
  });

  it("round-trips a stored identity and rejects tampering", () => {
    const identity = createDeviceIdentity();
    expect(readDeviceIdentity(identity)).toEqual(identity);
    expect(readDeviceIdentity(undefined)).toBeUndefined();
    expect(readDeviceIdentity({ publicKey: "x", secretKey: "y" })).toBeUndefined();
    // a secret that does not match the public half is not an identity
    const other = createDeviceIdentity();
    expect(
      readDeviceIdentity({ publicKey: identity.publicKey, secretKey: other.secretKey }),
    ).toBeUndefined();
  });

  it("proves possession over the challenge, and only over it", () => {
    const identity = createDeviceIdentity();
    const code = "device-code-of-this-sign-in";
    const proof = signDeviceChallenge(identity, code);
    expect(verifyDeviceChallenge(identity.key, identity.publicKey, code, proof)).toBe(true);
    // replay against another sign-in, another key, or a swapped public key fails
    expect(verifyDeviceChallenge(identity.key, identity.publicKey, "other-code", proof)).toBe(
      false,
    );
    const other = createDeviceIdentity();
    expect(verifyDeviceChallenge(other.key, identity.publicKey, code, proof)).toBe(false);
    expect(verifyDeviceChallenge(identity.key, other.publicKey, code, proof)).toBe(false);
    expect(verifyDeviceChallenge(identity.key, identity.publicKey, code, "garbage")).toBe(false);
  });
});
