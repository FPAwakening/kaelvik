import { describe, expect, it } from "vitest";
import { compareVersions, releaseBase, satisfies } from "./semver.js";
import {
  canonicalJson,
  generateSigningKey,
  publicKeyOf,
  signManifest,
  verifyManifest,
} from "./signing.js";

describe("signatures", () => {
  const key = generateSigningKey();
  const manifest = {
    id: "a.b",
    version: "1.0.0",
    files: [{ path: "x", sha256: "0".repeat(64), size: 1 }],
  };

  it("writes canonical JSON whatever the key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: "x" }] })).toBe('{"a":[{"c":"x","d":2}],"b":1}');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it("accepts a manifest signed by a trusted key", () => {
    const signed = signManifest(manifest, "k1", key.privateKey);
    expect(publicKeyOf(key.privateKey)).toBe(key.publicKey);
    expect(verifyManifest(signed, { k1: key.publicKey })).toBeUndefined();
    // Reordering fields does not change what was signed.
    const reordered = {
      signature: signed.signature,
      files: signed.files,
      version: signed.version,
      id: signed.id,
    };
    expect(verifyManifest(reordered, { k1: key.publicKey })).toBeUndefined();
  });

  it("refuses a changed manifest, an unknown key and another key's signature", () => {
    const signed = signManifest(manifest, "k1", key.privateKey);
    const changed = { ...signed, files: [{ path: "x", sha256: "1".repeat(64), size: 1 }] };
    expect(verifyManifest(changed, { k1: key.publicKey })).toMatch(/签名校验失败/);
    expect(verifyManifest(signed, { other: key.publicKey })).toMatch(/不在受信任的列表里/);
    expect(verifyManifest(signed, { k1: generateSigningKey().publicKey })).toMatch(/签名校验失败/);
    expect(verifyManifest({ ...signed, signature: undefined }, { k1: key.publicKey })).toMatch(
      /没有 Ed25519 签名/,
    );
    expect(verifyManifest(signed, { k1: "zz" })).toMatch(/签名校验失败/);
    // A key id inherited from Object.prototype is not a trusted key.
    expect(
      verifyManifest({ ...signed, signature: { ...signed.signature, keyId: "toString" } }, {}),
    ).toMatch(/不在受信任/);
  });
});

describe("versions", () => {
  it("orders versions and pre-releases", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("1.2.0-dev.5+gabc123", "1.2.0")).toBeLessThan(0);
    expect(compareVersions("1.2.0-rc.10", "1.2.0-rc.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.0-alpha.1", "1.2.0-alpha.beta")).toBeLessThan(0);
    expect(compareVersions("1.2.0-beta.2", "1.2.0-beta")).toBeGreaterThan(0);
  });

  it("names the release line a dev stamp was cut after", () => {
    expect(releaseBase("0.0.0-dev.63f4968")).toBe("0.0.0");
    expect(releaseBase("1.2.0-dev.5+gabc123")).toBe("1.2.0");
    expect(releaseBase("1.2.0-beta")).toBe("1.2.0-beta");
    expect(releaseBase("1.2.0")).toBe("1.2.0");
  });

  it("checks compatibility ranges", () => {
    expect(satisfies("0.3.0", ">=0.1.0")).toBe(true);
    expect(satisfies("0.3.0", ">=0.1.0 <0.3.0")).toBe(false);
    expect(satisfies("1.4.2", "^1.2.0")).toBe(true);
    expect(satisfies("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfies("1.2.9", "~1.2.0")).toBe(true);
    expect(satisfies("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfies("1.3.0", "1.x")).toBe(true);
    expect(satisfies("3.0.0", "<2 || >=3")).toBe(true);
    expect(satisfies("0.0.0", "*")).toBe(true);
  });
});
