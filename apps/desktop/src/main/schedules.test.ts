import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Schedules } from "./schedules.js";

/** A store with a clock the test sets; times are local. */
function fixture() {
  const file = join(mkdtempSync(join(tmpdir(), "kaelvik-sched-")), "schedules.json");
  let now = new Date("2026-03-10T08:30:00").getTime();
  return { file, store: new Schedules(file, () => now), set: (at: number) => (now = at) };
}

const AT = (text: string) => new Date(text).getTime();

describe("Schedules", () => {
  it("adds a schedule with its next fire computed in local time", async () => {
    const { store } = fixture();
    const item = await store.create("/ws", "run the tests", "0 9 * * 1-5");
    expect(item).not.toBeUndefined();
    expect(item?.nextAt).toBe(AT("2026-03-10T09:00"));
    expect(await store.list("/ws")).toHaveLength(1);
    // Another workspace does not see it.
    expect(await store.list("/other")).toHaveLength(0);
    // The page that shows every project's lists it beside the others, newest first.
    await store.create("/other", "tidy up", "0 10 * * *");
    expect((await store.all()).map((each) => each.workspace)).toEqual(["/ws", "/other"]);
  });

  it("refuses an empty prompt, a bad expression and a day that never comes", async () => {
    const { store } = fixture();
    expect(await store.create("/ws", "  ", "0 9 * * *")).toBeUndefined();
    expect(await store.create("/ws", "x", "not cron")).toBeUndefined();
    expect(await store.create("/ws", "x", "0 0 30 2 *")).toBeUndefined();
  });

  it("fires what is due, remembers when, and moves the next fire on", async () => {
    const { store, set } = fixture();
    await store.create("/ws", "hourly report", "30 * * * *");
    set(AT("2026-03-10T09:31"));
    const due = await store.due("/ws");
    expect(due).toHaveLength(1);
    expect(due[0]?.lastAt).toBe(AT("2026-03-10T09:31"));
    expect(due[0]?.nextAt).toBe(AT("2026-03-10T10:30"));
    // The same moment does not fire twice.
    expect(await store.due("/ws")).toHaveLength(0);
  });

  it("skips what went by while closed instead of catching up", async () => {
    const { store, set } = fixture();
    await store.create("/ws", "every minute", "* * * * *");
    // Three hours later only the one moment due fires — not 180 of them.
    set(AT("2026-03-10T11:45"));
    const due = await store.due("/ws");
    expect(due).toHaveLength(1);
    expect(due[0]?.nextAt).toBe(AT("2026-03-10T11:46"));
  });

  it("dueAll crosses projects: a closed project's moment comes due too", async () => {
    const { store, set } = fixture();
    await store.create("/ws", "open project", "30 * * * *");
    await store.create("/elsewhere", "closed project", "30 * * * *");
    set(AT("2026-03-10T09:31"));
    const due = await store.dueAll();
    expect(due.map((item) => item.workspace).sort()).toEqual(["/elsewhere", "/ws"]);
    // Consumed either way: asking one workspace afterwards finds nothing.
    expect(await store.due("/ws")).toHaveLength(0);
    expect(await store.dueAll()).toHaveLength(0);
    // Paused and future ones stay out of it.
    const later = await store.create("/later", "not yet", "0 23 * * *");
    expect(later).not.toBeUndefined();
    set(AT("2026-03-10T09:32"));
    expect(await store.dueAll()).toHaveLength(0);
  });

  it("keeps a paused schedule quiet and recomputes when resumed", async () => {
    const { store, set } = fixture();
    const item = await store.create("/ws", "standup", "0 9 * * *");
    expect(item).not.toBeUndefined();
    expect(await store.setEnabled(item?.id ?? "", false)).toBe(true);
    set(AT("2026-03-10T10:00"));
    expect(await store.due("/ws")).toHaveLength(0);
    expect(await store.setEnabled(item?.id ?? "", true)).toBe(true);
    const after = (await store.list("/ws"))[0];
    expect(after?.nextAt).toBe(AT("2026-03-11T09:00"));
  });

  it("removes a schedule and keeps everything across a reload", async () => {
    const { file, store } = fixture();
    const keep = await store.create("/ws", "keep", "0 9 * * *");
    const gone = await store.create("/ws", "gone", "0 10 * * *");
    expect(await store.remove(gone?.id ?? "")).toBe(true);
    expect(await store.remove(gone?.id ?? "")).toBe(false);
    const reloaded = new Schedules(file);
    const list = await reloaded.list("/ws");
    expect(list.map((item) => item.id)).toEqual([keep?.id]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
  });
});
