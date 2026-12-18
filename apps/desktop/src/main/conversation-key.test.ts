import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { conversationKey, type KeySealer } from "./conversation-key.js";

const file = () => join(mkdtempSync(join(tmpdir(), "kaelvik-conversation-key-")), "k", "c.key");

/** A stand-in credential store: reversible, and able to refuse like one from another account. */
function sealer(overrides: Partial<KeySealer> = {}): KeySealer {
  return {
    available: () => true,
    encrypt: (text) => Buffer.from(`sealed:${text}`),
    decrypt: (sealed) => {
      const text = sealed.toString();
      if (!text.startsWith("sealed:")) throw new Error("cannot open");
      return text.slice("sealed:".length);
    },
    durable: async () => {},
    ...overrides,
  };
}

describe("conversationKey", () => {
  it("makes a key once, wrapped on disk, and returns the same one afterwards", async () => {
    const at = file();
    const first = await conversationKey(at, sealer());
    expect(first?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(await first?.persisted).toBe(true);
    expect(readFileSync(at, "utf8")).toBe(`sealed:${first?.key}`);
    const durable = vi.fn(async () => {});
    const again = await conversationKey(at, sealer({ durable }));
    expect(again?.key).toBe(first?.key);
    expect(await again?.persisted).toBe(true);
    // A key read back from its file has nothing left to wait for.
    expect(durable).not.toHaveBeenCalled();
  });

  it("hands a new key out at once, and writes its file only when the wrapper is durable", async () => {
    const at = file();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const made = await conversationKey(at, sealer({ durable: () => gate }));
    expect(made?.key).toMatch(/^[0-9a-f]{64}$/);
    let settled = false;
    void made?.persisted.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Usable in memory, but not kept: nothing may be written under it yet.
    expect(settled).toBe(false);
    expect(existsSync(at)).toBe(false);
    release();
    expect(await made?.persisted).toBe(true);
    expect(readFileSync(at, "utf8")).toBe(`sealed:${made?.key}`);
  });

  it("stores nothing where there is no credential store", async () => {
    const at = file();
    expect(await conversationKey(at, sealer({ available: () => false }))).toBeUndefined();
    expect(existsSync(at)).toBe(false);
  });

  it("never replaces a key it cannot open", async () => {
    const at = file();
    await (await conversationKey(at, sealer()))?.persisted;
    writeFileSync(at, "from another account");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await conversationKey(at, sealer())).toBeUndefined();
      expect(quiet).toHaveBeenCalledTimes(1);
    } finally {
      quiet.mockRestore();
    }
    expect(readFileSync(at, "utf8")).toBe("from another account");
  });

  it("never replaces a key that opens to something that is not a key", async () => {
    const at = file();
    await (await conversationKey(at, sealer()))?.persisted;
    writeFileSync(at, "sealed:not-hex");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await conversationKey(at, sealer())).toBeUndefined();
    } finally {
      quiet.mockRestore();
    }
    expect(readFileSync(at, "utf8")).toBe("sealed:not-hex");
  });

  it("says the key is not kept when another one reached the file first, and leaves that one", async () => {
    const at = file();
    const theirs = "7f".repeat(32);
    const racing = sealer({
      durable: async () => {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, `sealed:${theirs}`);
      },
    });
    const made = await conversationKey(at, racing);
    expect(made?.key).not.toBe(theirs);
    expect(await made?.persisted).toBe(false);
    expect(readFileSync(at, "utf8")).toBe(`sealed:${theirs}`);
  });

  it("says the key is not kept when the wrapper never becomes durable", async () => {
    const at = file();
    const made = await conversationKey(
      at,
      sealer({
        durable: async () => {
          throw new Error("no wrapper");
        },
      }),
    );
    expect(await made?.persisted).toBe(false);
    expect(existsSync(at)).toBe(false);
  });
});
