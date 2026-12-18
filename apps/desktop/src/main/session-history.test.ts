import type { Message } from "@kaelvik/engine";
import { describe, expect, it, vi } from "vitest";
import { completeHistory, contiguousPage, queueHistory } from "./session-history.js";
import type { StoredSession } from "./sessions.js";

const session: StoredSession = {
  id: "one",
  title: "first",
  workspace: "here",
  createdAt: 1,
  updatedAt: 1,
  messages: [],
};
const messages: Message[] = ["one", "two", "three"].map((content) => ({ role: "user", content }));
const initial = () => ({ stored: 0, writes: Promise.resolve(), missing: 0 });

describe("session history", () => {
  it("refuses missing or overlapping pages and snapshots with changing totals", () => {
    const page = { start: 3, total: 6, revision: 7, messages };
    expect(contiguousPage(page)).toBe(true);
    expect(contiguousPage(page, 5)).toBe(false);
    expect(contiguousPage(page, 6, { total: 7, revision: 7 })).toBe(false);
    expect(contiguousPage(page, 6, { total: 6, revision: 8 })).toBe(false);
    expect(contiguousPage({ ...page, start: 6, messages: [] })).toBe(false);
    expect(contiguousPage({ start: 0, total: 0, revision: 1, messages: [] })).toBe(true);
  });

  it("never accepts a failed or incomplete prefix, even when the promise resolved", async () => {
    const c = { missing: 2, full: Promise.reject<void>(new Error("failed")) };
    expect(await completeHistory(c)).toBe(false);
    c.full = Promise.resolve();
    expect(await completeHistory(c)).toBe(false);
    expect(
      await completeHistory({
        ...c,
        startRest() {
          this.missing = 0;
        },
      }),
    ).toBe(true);
    const append = vi.fn();
    expect(
      await queueHistory({ ...initial(), missing: 2 }, session, messages, append, vi.fn()),
    ).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it("holds later offsets until the preceding reply and retries the identical batch", async () => {
    const c = initial();
    let fail: (reason: Error) => void = () => {};
    const pending = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const append = vi
      .fn<Parameters<typeof queueHistory>[3]>()
      .mockImplementationOnce(() => pending)
      .mockResolvedValueOnce({ count: 2, revision: 3 })
      .mockResolvedValueOnce({ count: 3, revision: 5 });
    const failed = vi.fn();
    const one = queueHistory(c, session, messages.slice(0, 2), append, failed);
    const two = queueHistory(c, session, messages, append, failed);
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    expect(c.stored).toBe(0);
    fail(new Error("lost acknowledgement"));
    expect(await Promise.all([one, two])).toEqual([true, true]);
    expect(append.mock.calls[1]).toEqual(append.mock.calls[0]);
    expect(append.mock.calls[2]?.slice(2, 4)).toEqual([2, messages.slice(2)]);
    expect(append.mock.calls[2]?.[6]?.expectedRevision).toBe(3);
    expect(c.stored).toBe(3);
    expect(failed).not.toHaveBeenCalled();
  });

  it("recovers after a persistent failure without skipping a message", async () => {
    const c = initial();
    const append = vi
      .fn<Parameters<typeof queueHistory>[3]>()
      .mockRejectedValueOnce(new Error("full"))
      .mockResolvedValueOnce({ count: 0, revision: 1 })
      .mockResolvedValueOnce({ count: 1, revision: 2 })
      .mockResolvedValueOnce({ count: 3, revision: 5 });
    const failed = vi.fn();
    expect(await queueHistory(c, session, messages.slice(0, 1), append, failed)).toBe(false);
    expect(c.stored).toBe(0);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(await queueHistory(c, session, messages, append, failed)).toBe(true);
    expect(append.mock.calls[2]).toEqual(append.mock.calls[0]);
    expect(append.mock.calls[3]?.slice(2, 4)).toEqual([1, messages.slice(1)]);
    expect(c.stored).toBe(3);
  });

  it("only shortens a confirmed transcript for an explicit one-message withdrawal", async () => {
    const c = { ...initial(), stored: 3 };
    const append = vi
      .fn<Parameters<typeof queueHistory>[3]>()
      .mockResolvedValue({ count: 2, revision: 6 });
    expect(await queueHistory(c, session, [], append, vi.fn(), true)).toBe(false);
    expect(await queueHistory(c, session, messages.slice(0, 2), append, vi.fn())).toBe(false);
    expect(append).not.toHaveBeenCalled();
    expect(await queueHistory(c, session, messages.slice(0, 2), append, vi.fn(), true)).toBe(true);
    expect(append.mock.calls[0]?.[6]).toMatchObject({ truncateFrom: 3 });
    expect(c.stored).toBe(2);
  });
});
