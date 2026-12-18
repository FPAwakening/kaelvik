import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ApprovalRequest, CoreGateway } from "@kaelvik/agent-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mentionedNames, readMentions, refusedNotice } from "./mentions.js";

/** The real security core, so the test proves the core's rules apply, not a stand-in's. */
const BINARY = resolve(
  import.meta.dirname,
  "../../../../target/debug",
  process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
);
const SIGNAL = new AbortController().signal;

let workspace: string;
let core: CoreGateway;
let asked: ApprovalRequest[];

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "kaelvik-mentions-"));
  writeFileSync(join(workspace, "note.txt"), "hello from the note\n");
  writeFileSync(join(workspace, ".env"), "API_KEY=very-secret\n");
  asked = [];
  core = new CoreGateway({
    binary: BINARY,
    workspace,
    auditLog: join(workspace, "audit.jsonl"),
    snapshots: join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-snapshots`),
    approve: async (request) => {
      asked.push(request);
      return false;
    },
  });
});

afterEach(async () => {
  await core.close();
  rmSync(workspace, { recursive: true, force: true });
});

describe("@ mentions", () => {
  it("finds each name once, at most four, without trailing punctuation", () => {
    expect(mentionedNames("看看 @a.ts, 和@b.ts。还有 @a.ts @c @d @e")).toEqual([
      "a.ts",
      "b.ts",
      "c",
      "d",
    ]);
  });

  it("attaches an ordinary file as the core reads it", async () => {
    const found = await readMentions("explain @note.txt", workspace, core, SIGNAL);
    expect(found.refused).toEqual([]);
    expect(found.attachments).toHaveLength(1);
    expect(found.attachments[0]).toMatchObject({ kind: "file", name: "note.txt" });
    expect(JSON.stringify(found.attachments)).toContain("hello from the note");
  });

  it("never attaches a protected file, and says why it was left out", async () => {
    const found = await readMentions("what is in @.env?", workspace, core, SIGNAL);
    expect(found.attachments).toEqual([]);
    expect(JSON.stringify(found)).not.toContain("very-secret");
    expect(found.refused.map((item) => item.name)).toEqual([".env"]);
    expect(refusedNotice(found.refused)).toContain(".env");
  });

  it("refuses a path outside the project and ignores words that are not files", async () => {
    const found = await readMentions(
      "mail me@example.com about @../../etc/passwd",
      workspace,
      core,
      SIGNAL,
    );
    expect(found.attachments).toEqual([]);
    expect(found.refused).toEqual([{ name: "../../etc/passwd", reason: "不在项目目录里" }]);
  });
});
