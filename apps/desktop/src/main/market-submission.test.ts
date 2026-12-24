import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubmissionDraft } from "../shared.js";
import { registerMarketSubmission } from "./market-submission.js";

const testHost = vi.hoisted(() => ({
  window: {},
  calls: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  open: vi.fn(),
  save: vi.fn(),
}));
vi.mock("electron", () => ({
  dialog: { showOpenDialog: testHost.open, showSaveDialog: testHost.save },
}));
vi.mock("./context.js", () => ({
  ctx: () => ({ window: testHost.window }),
  handle: (name: string, work: (...args: unknown[]) => Promise<unknown>) =>
    testHost.calls.set(name, work),
}));
vi.mock("./i18n.js", () => ({ t: (key: string) => key }));

describe("export approval for public submissions", () => {
  let tmp: string, root: string, source: string, destination: string, allowed: boolean;
  const draft = async () =>
    (await testHost.calls.get("market:submissionDraft")?.()) as SubmissionDraft;
  const save = async (hash: string) => testHost.calls.get("market:submissionSave")?.(hash);
  beforeEach(async () => {
    tmp = await realpath(tmpdir());
    root = await mkdtemp(join(tmp, "kaelvik-submission-export-"));
    source = join(root, "acme.notes");
    destination = join(root, "notes.submission.json");
    await mkdir(source);
    await writeFile(
      join(source, "extension.json"),
      JSON.stringify({
        id: "acme.notes",
        name: "Notes",
        version: "1.0.0",
        type: "skill",
        description: "Extract decisions.",
        author: { name: "Acme" },
        engines: { kaelvik: ">=0.0.0" },
        permissions: ["agent.skill"],
        entry: "SKILL.md",
      }),
    );
    await writeFile(join(source, "SKILL.md"), "List the decisions provided.");
    testHost.open.mockReset().mockResolvedValue({ canceled: false, filePaths: [source] });
    testHost.save.mockReset().mockResolvedValue({ canceled: false, filePath: destination });
    allowed = true;
    testHost.window = {};
    registerMarketSubmission(async () => allowed);
  });
  afterEach(async () => {
    expect(dirname(root)).toBe(tmp);
    expect(basename(root)).toMatch(/^kaelvik-submission-export-/);
    await rm(root, { recursive: true, force: true });
  });
  it("denies a managed export before selecting or writing; rechecks after the native dialog", async () => {
    allowed = false;
    expect(await draft()).toEqual({ error: "market.submission.denied" });
    expect(testHost.open).not.toHaveBeenCalled();
    allowed = true;
    const preview = await draft();
    testHost.save.mockImplementationOnce(async () => {
      allowed = false;
      return { canceled: false, filePath: destination };
    });
    expect(await save(preview.packageDigest)).toEqual({ error: "market.submission.denied" });
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps a preview scoped to its window and never overwrites the author's files", async () => {
    const preview = await draft();
    const owner = testHost.window;
    testHost.window = {};
    expect(await save(preview.packageDigest)).toEqual({ error: "market.submission.changed" });
    expect(testHost.save).not.toHaveBeenCalled();
    testHost.window = owner;
    testHost.save.mockResolvedValueOnce({ canceled: false, filePath: join(source, "new.json") });
    expect(await save(preview.packageDigest)).toEqual({ error: "market.submission.destination" });
    await writeFile(destination, "Previous export");
    expect(await save(preview.packageDigest)).toEqual({ error: "market.submission.destination" });
    expect(await readFile(destination, "utf8")).toBe("Previous export");
  });
});
