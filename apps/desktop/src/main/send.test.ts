import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => "." },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));

import type { SessionEvent } from "../shared.js";
import type { Conversation } from "./context.js";
import { costOf } from "./run-spend.js";
import { createSend, type SendDeps } from "./send.js";

/** A conversation with only what the start of a turn touches. */
function conversation(): Conversation {
  return {
    id: "c1",
    root: ".",
    history: [],
    queue: [],
    full: Promise.resolve(),
    boot: Promise.resolve(),
  } as unknown as Conversation;
}

/** Deps that get a turn as far as marking the conversation running, then whatever `over` says. */
function deps(told: SessionEvent[], over: Partial<SendDeps>): SendDeps {
  const base: Partial<SendDeps> = {
    policy: () => ({ network: { state: "advisory" } }) as ReturnType<SendDeps["policy"]>,
    orgModel: () => undefined,
    orgRestricted: () => false,
    market: () => ({}) as ReturnType<SendDeps["market"]>,
    account: { token: undefined } as SendDeps["account"],
    settings: { profile: () => undefined, auto: false } as unknown as SendDeps["settings"],
    model: () => ({}) as ReturnType<SendDeps["model"]>,
    extensionDirs: () => [],
    tell: (_c, event) => void told.push(event),
    uploadAudit: () => undefined,
    ...over,
  };
  return base as SendDeps;
}

describe("send", () => {
  it("ends the turn with the reason when it fails before the run starts", async () => {
    const told: SessionEvent[] = [];
    const c = conversation();
    const send = createSend(
      deps(told, {
        market: () => {
          throw new Error("market is not ready");
        },
      }),
    );
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await send(c, "hello");
    quiet.mockRestore();
    expect(told).toEqual([
      expect.objectContaining({ type: "run_end", reason: "error", error: "market is not ready" }),
    ]);
    expect(c.running).toBeUndefined();
  });

  it("stops counting as running when it fails after being marked so", async () => {
    const told: SessionEvent[] = [];
    const c = conversation();
    const send = createSend(
      deps(told, {
        shownAttachments: () => {
          throw new Error("broke while starting");
        },
      }),
    );
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await send(c, "hello");
    quiet.mockRestore();
    expect(c.running).toBeUndefined();
    expect(told.at(-1)).toMatchObject({
      type: "run_end",
      reason: "error",
      error: "broke while starting",
    });
    // The next message starts a turn of its own instead of queueing behind a run that is gone.
    await send(c, "again");
    expect(c.queue).toEqual([]);
  });
});

describe("costOf", () => {
  it("prices plain input and output, and cache tokens at their own price", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 200_000 };
    expect(costOf(usage, { inputPrice: 0.8, outputPrice: 2.8, cacheReadPrice: 0.23 })).toBeCloseTo(
      0.8 * 0.8 + 0.2 * 0.23 + 0.1 * 2.8,
    );
    // Without a cache price, cached tokens bill at the input price.
    expect(costOf(usage, { inputPrice: 0.8, outputPrice: 2.8 })).toBeCloseTo(1 * 0.8 + 0.1 * 2.8);
  });

  it("bills cache writes at their own price and never lets plain input go negative", () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 60,
      cachedWriteTokens: 40,
    };
    expect(costOf(usage, { inputPrice: 2, outputPrice: 8, cacheWritePrice: 2.5 })).toBeCloseTo(
      (60 * 2 + 40 * 2.5 + 10 * 8) / 1_000_000,
    );
    const odd = { inputTokens: 50, outputTokens: 0, cachedInputTokens: 60 };
    expect(costOf(odd, { inputPrice: 2 })).toBeCloseTo((60 * 2) / 1_000_000);
  });
});
