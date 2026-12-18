import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listVisits, recordVisit } from "./browser-history.js";

let dir: string;
vi.mock("electron", () => ({ app: { getPath: () => dir } }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaelvik-history-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("scopes recent pages by project and deduplicates the path without secrets", () => {
  recordVisit("one", "https://example.test/orders?token=abc#row", "token=abc");
  recordVisit("one", "https://example.test/orders?token=xyz", "token=xyz");
  recordVisit("one", "https://user:pass@example.test/private", "Private");
  recordVisit("two", "https://example.test/help", "Help");
  expect(listVisits("one")).toEqual([
    { url: "https://example.test/orders", title: "", at: expect.any(Number) },
  ]);
  expect(listVisits("two")).toEqual([
    { url: "https://example.test/help", title: "Help", at: expect.any(Number) },
  ]);
});
