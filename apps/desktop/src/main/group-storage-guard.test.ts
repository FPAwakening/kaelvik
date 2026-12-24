import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false }, safeStorage: {} }));

import { groupStorageAllowed } from "./group-storage-guard.js";

describe("group storage trust", () => {
  it("requires available encryption on every platform", () => {
    for (const platform of ["win32", "darwin", "linux"] as const)
      expect(groupStorageAllowed(false, platform, "gnome_libsecret", false, true)).toBe(false);
  });

  it("never treats a packaged basic-text key as secure, including with the test switch", () => {
    expect(groupStorageAllowed(true, "linux", "basic_text", true, false)).toBe(false);
    expect(groupStorageAllowed(true, "linux", "basic_text", true, true)).toBe(false);
    expect(groupStorageAllowed(true, "linux", "basic_text", false, false)).toBe(false);
    expect(groupStorageAllowed(true, "linux", "unknown", true, false)).toBe(false);
    expect(groupStorageAllowed(true, "linux", undefined, true, false)).toBe(false);
  });

  it("accepts the existing explicitly enabled unpackaged fixture key or a secure backend", () => {
    expect(groupStorageAllowed(true, "linux", "basic_text", false, true)).toBe(true);
    expect(groupStorageAllowed(true, "linux", "gnome_libsecret", true, false)).toBe(true);
    expect(groupStorageAllowed(true, "linux", "kwallet6", true, false)).toBe(true);
    expect(groupStorageAllowed(true, "win32", undefined, true, false)).toBe(true);
  });
});
