import type { CoreGateway } from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import { describe, expect, it, vi } from "vitest";
import { type CliConversation, writeHistory } from "./session-history.js";

function setup() {
  const current: CliConversation = { id: "one", stored: 0, revision: 0, writes: Promise.resolve() };
  const appendSession = vi.fn<CoreGateway["appendSession"]>();
  const save = (messages: Message[], clear = false) =>
    writeHistory(current, { appendSession }, messages, "title", undefined, clear);
  return { current, appendSession, save };
}

describe("command-line history", () => {
  it("recovers a lost receipt with the original batch before choosing the next offset", async () => {
    const { current, appendSession, save } = setup();
    const first: Message = { role: "user", content: "first" };
    const second: Message = { role: "user", content: "second" };
    appendSession
      .mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce({ count: 0, revision: 2 })
      .mockResolvedValueOnce({ count: 1, revision: 2 })
      .mockResolvedValueOnce({ count: 2, revision: 4 });
    await expect(save([first])).rejects.toThrow("Unexpected conversation offset");
    expect(current).toMatchObject({ stored: 0, revision: 0 });
    await save([first, second]);
    const [initial, retry, recovered, next] = appendSession.mock.calls;
    expect(initial?.[6]).toMatchObject({ writeId: expect.any(String), expectedRevision: 0 });
    expect(retry).toEqual(initial);
    expect(recovered).toEqual(initial);
    expect(next?.slice(2, 4)).toEqual([1, [second]]);
    expect(next?.[6]?.expectedRevision).toBe(2);
    expect(next?.[6]?.writeId).not.toBe(initial?.[6]?.writeId);
    expect(current).toMatchObject({ stored: 2, revision: 4 });
  });

  it("preserves an explicit clear even while the preceding write cannot be confirmed", async () => {
    const { current, appendSession, save } = setup();
    const lost = new Error("lost reply");
    appendSession
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce({ count: 1, revision: 2 })
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce({ count: 0, revision: 4 })
      .mockResolvedValueOnce({ count: 1, revision: 6 });
    await expect(save([{ role: "user", content: "old" }])).rejects.toThrow(lost);
    await expect(save([], true)).rejects.toThrow(lost);
    const fresh: Message = { role: "user", content: "fresh" };
    await save([fresh]);
    const [, , , , clear, retry, next] = appendSession.mock.calls;
    expect(clear?.[6]).toMatchObject({ expectedRevision: 2, truncateFrom: 1 });
    expect(retry).toEqual(clear);
    expect(next?.slice(2, 4)).toEqual([0, [fresh]]);
    expect(next?.[6]).toEqual({ writeId: expect.any(String), expectedRevision: 4 });
    expect(current).toMatchObject({ stored: 1, revision: 6 });
    await expect(save([])).rejects.toThrow("Unexpected shorter transcript");
    expect(appendSession).toHaveBeenCalledTimes(7);
  });
});
