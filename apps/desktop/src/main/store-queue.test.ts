import { describe, expect, it } from "vitest";
import { holdStore, inStore, storeHeld } from "./store-queue.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the store's write queue", () => {
  it("runs writes one after another, in the order they were asked for, past a failure", async () => {
    const order: string[] = [];
    const first = inStore(async () => {
      await tick();
      order.push("first");
    });
    const failing = inStore(async () => {
      order.push("failing");
      throw new Error("refused");
    });
    const last = inStore(async () => {
      order.push("last");
      return 7;
    });
    await first;
    await expect(failing).rejects.toThrow("refused");
    expect(await last).toBe(7);
    expect(order).toEqual(["first", "failing", "last"]);
  });

  it("holds every write until the key is kept, then lets them through in order", async () => {
    let keep: (kept: boolean) => void = () => {};
    holdStore(
      new Promise<boolean>((resolve) => {
        keep = resolve;
      }),
    );
    expect(storeHeld()).toBe(true);
    const order: string[] = [];
    const one = inStore(async () => {
      order.push("one");
    });
    const two = inStore(async () => {
      order.push("two");
    });
    await tick();
    expect(order).toEqual([]);
    keep(true);
    await Promise.all([one, two]);
    expect(order).toEqual(["one", "two"]);
    expect(storeHeld()).toBe(false);
  });

  it("refuses every write once the key could not be kept", async () => {
    holdStore(Promise.resolve(false));
    let ran = false;
    await expect(
      inStore(async () => {
        ran = true;
      }),
    ).rejects.toThrow();
    expect(ran).toBe(false);
    // A later run with a kept key writes again.
    holdStore(Promise.resolve(true));
    expect(await inStore(async () => "written")).toBe("written");
  });
});
