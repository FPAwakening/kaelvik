import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditUpload } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import { AuditUploader, Refused } from "./audit-upload.js";

const line = (target: string) =>
  `${JSON.stringify({ ts: 1, tool: "shell_run", target, decision: "asked", detail: "", project: "p", actor: "a" })}\n`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-upload-"));
  const log = join(dir, "audit.jsonl");
  const received: AuditUpload[] = [];
  let failure: Error | undefined;
  const uploader = new AuditUploader(log, join(dir, "state.json"), async (upload) => {
    if (failure !== undefined) throw failure;
    received.push(upload);
  });
  return {
    dir,
    log,
    received,
    uploader,
    fail: (error: Error | undefined) => {
      failure = error;
    },
    targets: () => received.flatMap((upload) => upload.events.map((event) => event.target)),
  };
}

describe("AuditUploader", () => {
  it("names the subagent that made a record in its detail", async () => {
    const t = setup();
    writeFileSync(
      t.log,
      `${JSON.stringify({ ts: 1, tool: "file_write", target: "a.txt", decision: "approved", detail: "", project: "p", actor: "a", agent: "sa-1a2b3c4d" })}\n${line("plain")}`,
    );
    await t.uploader.flush();
    expect(t.received[0]?.events.map((event) => event.detail)).toEqual([
      "[subagent sa-1a2b3c4d]",
      "",
    ]);
  });

  it("sends each record once, in order, and nothing when there is nothing new", async () => {
    const t = setup();
    expect(await t.uploader.flush()).toBe(0);
    writeFileSync(t.log, line("one") + line("two"));
    expect(await t.uploader.flush()).toBe(2);
    expect(await t.uploader.flush()).toBe(0);
    appendFileSync(t.log, line("three"));
    expect(await t.uploader.flush()).toBe(1);
    expect(t.targets()).toEqual(["one", "two", "three"]);
  });

  it("identifies a record by where it sits in the log, so a resend carries the same identity", async () => {
    const t = setup();
    writeFileSync(t.log, line("one") + line("two"));
    t.fail(new Error("network down"));
    await expect(t.uploader.flush()).rejects.toThrow("network down");
    t.fail(undefined);
    await t.uploader.flush();
    const [upload] = t.received;
    expect(upload?.events.map((event) => event.seq)).toEqual([0, Buffer.byteLength(line("one"))]);
    expect(t.targets()).toEqual(["one", "two"]);
  });

  it("leaves a line that is still being written for the next pass", async () => {
    const t = setup();
    const whole = line("whole");
    const half = line("half");
    writeFileSync(t.log, whole + half.slice(0, 20));
    expect(await t.uploader.flush()).toBe(1);
    appendFileSync(t.log, half.slice(20));
    expect(await t.uploader.flush()).toBe(1);
    expect(t.targets()).toEqual(["whole", "half"]);
  });

  it("remembers its place across restarts and keeps the same device and log names", async () => {
    const t = setup();
    writeFileSync(t.log, line("one"));
    await t.uploader.flush();
    appendFileSync(t.log, line("two"));
    const restarted = new AuditUploader(t.log, join(t.dir, "state.json"), async (upload) => {
      t.received.push(upload);
    });
    await restarted.flush();
    expect(t.targets()).toEqual(["one", "two"]);
    expect(t.received[1]).toMatchObject({ device: t.received[0]?.device, log: t.received[0]?.log });
  });

  it("starts again under a new log name when the log is replaced by a shorter one", async () => {
    const t = setup();
    writeFileSync(t.log, line("one") + line("two"));
    await t.uploader.flush();
    writeFileSync(t.log, line("new"));
    await t.uploader.flush();
    expect(t.targets()).toEqual(["one", "two", "new"]);
    expect(t.received[1]?.log).not.toBe(t.received[0]?.log);
    expect(t.received[1]?.events[0]?.seq).toBe(0);
  });

  it("a refusal is loud, and lines that are not records are left behind", async () => {
    const t = setup();
    writeFileSync(t.log, `${line("bad")}not json\n`);
    t.fail(new Refused("invalid"));
    // Refused records are gone on the control plane for good; the pass says
    // so instead of reporting a healthy count.
    await expect(t.uploader.flush()).rejects.toThrow(/refused audit records permanently/);
    t.fail(undefined);
    appendFileSync(t.log, line("good"));
    // The cursor is past them: later records still upload, and the loss is
    // not re-announced on every pass.
    expect(await t.uploader.flush()).toBe(1);
    expect(t.targets()).toEqual(["good"]);
  });

  it("can leave what was recorded before uploading began on this machine", async () => {
    const t = setup();
    writeFileSync(t.log, line("before"));
    const uploader = new AuditUploader(
      t.log,
      join(t.dir, "later.json"),
      async (upload) => {
        t.received.push(upload);
      },
      { history: false },
    );
    expect(await uploader.flush()).toBe(0);
    appendFileSync(t.log, line("after"));
    expect(await uploader.flush()).toBe(1);
    expect(t.targets()).toEqual(["after"]);
  });
});
