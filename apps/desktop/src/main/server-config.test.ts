import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyServerConfig, keyFingerprint } from "./server-config.js";

const dir = () => mkdtempSync(join(tmpdir(), "kaelvik-server-config-"));
const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);

describe("applyServerConfig", () => {
  it("lets the saved file take the place of the environment, and remembers what the launch set", () => {
    const at = dir();
    writeFileSync(
      join(at, "server.json"),
      JSON.stringify({ url: "https://org.example.test", policyKey: KEY }),
    );
    const env: NodeJS.ProcessEnv = {
      KAELVIK_SERVER_URL: "https://launch.example.test",
      KAELVIK_POLICY_KEY: ` ${OTHER.toUpperCase()} `,
    };
    const config = applyServerConfig(at, env);
    expect(env.KAELVIK_SERVER_URL).toBe("https://org.example.test");
    expect(env.KAELVIK_POLICY_KEY).toBe(KEY);
    expect(config.atStart).toEqual({ url: "https://org.example.test", policyKey: KEY });
    // The key the installer set is still known after the file replaced it.
    expect(config.presetPolicyKey).toBe(OTHER);
  });

  it("leaves the environment alone when nothing is saved, and has no preset from a malformed key", () => {
    const env: NodeJS.ProcessEnv = { KAELVIK_POLICY_KEY: "not-a-key" };
    const config = applyServerConfig(dir(), env);
    expect(config.read()).toEqual({ url: "", policyKey: "" });
    expect(env.KAELVIK_SERVER_URL).toBeUndefined();
    expect(config.atStart).toEqual({ url: "", policyKey: "not-a-key" });
    expect(config.presetPolicyKey).toBe("");
  });

  it("reads a damaged file as nothing saved", () => {
    const at = dir();
    writeFileSync(join(at, "server.json"), "{ not json");
    expect(applyServerConfig(at, {}).read()).toEqual({ url: "", policyKey: "" });
  });

  it("refuses an address without a scheme, a malformed key, and half a pair, writing nothing", () => {
    const at = dir();
    const config = applyServerConfig(at, {});
    expect(config.write({ url: "org.example.test", policyKey: KEY })).toBeTypeOf("string");
    expect(config.write({ url: "https://org.example.test", policyKey: "abc" })).toBeTypeOf(
      "string",
    );
    expect(config.write({ url: "https://org.example.test", policyKey: "" })).toBeTypeOf("string");
    expect(config.write({ url: "", policyKey: KEY })).toBeTypeOf("string");
    expect(existsSync(join(at, "server.json"))).toBe(false);
  });

  it("saves a good pair trimmed and lower-cased, and an empty pair to leave the organization", () => {
    const at = dir();
    const config = applyServerConfig(at, {});
    expect(
      config.write({ url: " https://org.example.test// ", policyKey: KEY.toUpperCase() }),
    ).toBeUndefined();
    expect(JSON.parse(readFileSync(join(at, "server.json"), "utf8"))).toEqual({
      url: "https://org.example.test",
      policyKey: KEY,
    });
    expect(config.read()).toEqual({ url: "https://org.example.test", policyKey: KEY });
    expect(config.write({ url: "", policyKey: "" })).toBeUndefined();
    expect(config.read()).toEqual({ url: "", policyKey: "" });
  });
});

describe("keyFingerprint", () => {
  it("is eight groups of four, stable for a key and different for another", () => {
    const print = keyFingerprint(KEY);
    expect(print).toMatch(/^([0-9A-F]{4}-){7}[0-9A-F]{4}$/);
    expect(keyFingerprint(KEY)).toBe(print);
    expect(keyFingerprint(OTHER)).not.toBe(print);
  });
});
