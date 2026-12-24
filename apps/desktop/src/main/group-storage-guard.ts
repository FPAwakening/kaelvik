import { app, safeStorage } from "electron";
import { usesPlaintextTestKey } from "./sealing.js";

export function groupStorageAllowed(
  available: boolean,
  platform: NodeJS.Platform,
  backend: string | undefined,
  packaged: boolean,
  testKey: boolean,
) {
  // A production Linux host needs a real keyring. Existing headless fixture
  // tests may use the explicitly enabled test key, never a packaged app.
  return (
    available &&
    (platform !== "linux" ||
      (backend !== undefined && backend !== "unknown" && backend !== "basic_text") ||
      (backend === "basic_text" && !packaged && testKey))
  );
}

export function sealingAvailable() {
  return groupStorageAllowed(
    safeStorage.isEncryptionAvailable(),
    process.platform,
    process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : undefined,
    app.isPackaged,
    usesPlaintextTestKey(),
  );
}
