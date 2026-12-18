import { expect, it } from "vitest";
import { localServices } from "./localServices.js";

it("offers loopback service links without touching the network", () => {
  expect(
    localServices(
      "Local: http://localhost:5173/\n(http://localhost:5173/) https://[::1]:3443/a?q=1#top",
    ),
  ).toEqual(["http://localhost:5173/", "https://[::1]:3443/a?q=1#top"]);
  expect(
    localServices(
      "http://localhost.evil.test http://127.0.0.1@other.invalid http://bad@localhost https://example.org http://localhost:99999",
    ),
  ).toEqual([]);
});
