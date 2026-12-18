import { defineConfig } from "vitest/config";

export default defineConfig({
  // These tests drive real git and the real core binary; five seconds is not
  // enough headroom on a loaded machine.
  test: { include: ["src/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000 },
});
