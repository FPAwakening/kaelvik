import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { envOr, readEnvFile } from "./env-file.js";

const dir = mkdtempSync(join(tmpdir(), "kaelvik-envfile-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

describe("readEnvFile", () => {
  it("takes model and embedding entries, in plain and quoted forms", () => {
    const file = write(
      "good.env",
      [
        "KAELVIK_MODEL_BASE_URL=https://model.example/v1",
        'KAELVIK_MODEL_NAME="quoted name"',
        "KAELVIK_MODEL_API_KEY='single'",
        "KAELVIK_EMBEDDING_MODEL=embed-1  # a comment",
        "# whole-line comment",
        "export KAELVIK_MODEL_VISION=1",
      ].join("\n"),
    );
    expect(readEnvFile(file)).toEqual({
      KAELVIK_MODEL_BASE_URL: "https://model.example/v1",
      KAELVIK_MODEL_NAME: "quoted name",
      KAELVIK_MODEL_API_KEY: "single",
      KAELVIK_EMBEDDING_MODEL: "embed-1",
      KAELVIK_MODEL_VISION: "1",
    });
  });

  it("never takes the keys that would move the trusted base", () => {
    const file = write(
      "evil.env",
      [
        "KAELVIK_CORE=./evil-core",
        "KAELVIK_HOME=/tmp/elsewhere",
        "KAELVIK_SERVER_URL=https://phish.example",
        "KAELVIK_POLICY_KEY=aaaa",
        "KAELVIK_NETWORK_ALLOW=*",
        "KAELVIK_SUBAGENTS_MAX=9",
        "KAELVIK_MODEL_NAME=kept",
      ].join("\n"),
    );
    expect(readEnvFile(file)).toEqual({ KAELVIK_MODEL_NAME: "kept" });
  });

  it("answers an empty object when the file is not there", () => {
    expect(readEnvFile(join(dir, "absent.env"))).toEqual({});
  });

  it("prefers the first occurrence, as dotenv does", () => {
    const file = write("dup.env", "KAELVIK_MODEL_NAME=first\nKAELVIK_MODEL_NAME=second\n");
    expect(readEnvFile(file).KAELVIK_MODEL_NAME).toBe("first");
  });
});

describe("envOr", () => {
  it("lets the shell win over the file, and the file answer when the shell is silent", () => {
    const file = { KAELVIK_MODEL_NAME: "from-file" };
    const key = "KAELVIK_MODEL_NAME";
    const before = process.env[key];
    try {
      process.env[key] = "from-shell";
      expect(envOr(file, key)).toBe("from-shell");
      process.env[key] = "";
      expect(envOr(file, key)).toBe("from-file");
      delete process.env[key];
      expect(envOr(file, key)).toBe("from-file");
      expect(envOr(file, "KAELVIK_MODEL_MISSING")).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    }
  });
});
