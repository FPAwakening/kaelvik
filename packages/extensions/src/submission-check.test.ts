import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeSamplePackages } from "./fixtures.js";
import { createSubmission, submissionDigest } from "./publish.js";
import { decodeSubmission, SUBMISSION_MAX_BYTES } from "./submission-check.js";

async function packageUnderReview(kind: "skill" | "theme" | "hero" = "skill") {
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(join(tmp, "market-decoder-"));
  try {
    const dir = (await writeSamplePackages(root))[kind];
    const source = join(dir, "extension.json");
    const manifest = JSON.parse(await readFile(source, "utf8"));
    manifest.id = `sample.${kind}`;
    await writeFile(source, JSON.stringify(manifest));
    return await createSubmission(dir);
  } finally {
    if (dirname(await realpath(root)) === tmp) await rm(root, { recursive: true, force: true });
  }
}

describe("submission inspection", () => {
  it("reads exactly the entry bytes in an author-generated submission", async () => {
    const bundle = await packageUnderReview();
    const read = decodeSubmission(bundle, "1.0.0");
    expect(read.manifest.id).toBe(bundle.id);
    expect(read.files.get(read.manifest.entry)?.toString("utf8")).toBe(read.content);
    expect(read.packageDigest).toBe(submissionDigest(bundle));
    expect(read.manifest.files).toHaveLength(bundle.files.length - 1);
    expect(read.files.has("extension.json")).toBe(true);
  });

  it("preserves the validated authored theme and artwork bytes", async () => {
    for (const kind of ["theme", "hero"] as const) {
      const bundle = await packageUnderReview(kind);
      const checked = decodeSubmission(bundle);
      expect(checked.content).toEqual(JSON.parse(checked.entryText));
      for (const { path, base64 } of bundle.files) {
        expect(checked.files.get(path)?.toString("base64")).toBe(base64);
      }
    }
  });

  it("checks the approval fields, byte counts, order, digest and canonical encoding", async () => {
    const bundle = await packageUnderReview();
    const first = bundle.files[0];
    if (!first) throw new Error("Missing package fixture");
    for (const wrong of [
      { ...bundle, permissions: [] },
      { ...bundle, id: "other.notes" },
      { ...bundle, version: "1.2.3" },
      { ...bundle, type: "theme" },
      { ...bundle, packageDigest: "0".repeat(64) },
      { ...bundle, files: [...bundle.files].reverse() },
      { ...bundle, files: [{ ...first, sha256: "0".repeat(64) }, ...bundle.files.slice(1)] },
      {
        ...bundle,
        files: [{ ...first, size: SUBMISSION_MAX_BYTES + 1 }, ...bundle.files.slice(1)],
      },
      {
        ...bundle,
        files: [{ ...first, base64: ` ${first.base64.slice(1)}` }, ...bundle.files.slice(1)],
      },
    ])
      expect(() => decodeSubmission(wrong)).toThrow();
  });

  it("accepts only canonical, portable data-file names and a single description", async () => {
    const bundle = await packageUnderReview();
    const first = bundle.files[0];
    if (!first) throw new Error("Missing package fixture");
    for (const path of [
      "CON.md",
      "nested/package.json",
      "notes/aux.json",
      "notes./a.md",
      "manifest.json",
      "EXTENSION.JSON",
      "notes.js",
      "",
    ]) {
      const files = [...bundle.files, { ...first, path }].sort((a, b) =>
        a.path < b.path ? -1 : 1,
      );
      const changed = { ...bundle, files };
      expect(() =>
        decodeSubmission({ ...changed, packageDigest: submissionDigest(changed) }),
      ).toThrow();
    }
  });
});
