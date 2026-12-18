import { afterEach, expect, it, vi } from "vitest";
import { ApiFailure, api } from "./api.js";
import { retryDelay } from "./read.js";

afterEach(() => vi.unstubAllGlobals());

it("backs off on a transient outage without retrying failed authorization", () => {
  const unavailable = new ApiFailure(503, "unavailable", "Service unavailable");
  expect([1, 2, 3, 4].map((n) => retryDelay(unavailable, n))).toEqual([
    3000,
    6000,
    12000,
    undefined,
  ]);
  expect(retryDelay(new ApiFailure(403, "denied", "Forbidden"), 1)).toBeUndefined();
});

it("retains the HTTP status for an HTML sign-in challenge", async () => {
  vi.stubGlobal("fetch", async () => new Response("<html>Sign in</html>", { status: 401 }));
  await expect(api.me()).rejects.toMatchObject({ status: 401 });
});
