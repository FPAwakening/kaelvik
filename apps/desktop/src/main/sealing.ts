import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { app, safeStorage } from "electron";

/** The test escape wraps with a fixed key: no OS-side key is ever persisted, so there is nothing to wait for. */
let plaintext = false;
export function sealPlaintext(): void {
  plaintext = true;
}

/** Only the existing unpackaged Linux test entry enables the fixed test key. */
export function usesPlaintextTestKey(): boolean {
  return !app.isPackaged && plaintext;
}

/** Whether Chromium's own wrapping key has reached the disk ("Local State" → os_crypt). */
async function wrapperKeyOnDisk(): Promise<boolean> {
  try {
    const raw = await readFile(join(app.getPath("userData"), "Local State"), "utf8");
    return /"os_crypt"\s*:\s*\{[^}]*"(encrypted_key|app_bound_encrypted_key)"/s.test(raw);
  } catch {
    return false;
  }
}

let durable: Promise<void> | undefined;

/**
 * Resolves once the OS credential wrapper has persisted its own key. On
 * Windows Chromium creates that key on the first `encryptString` and flushes
 * "Local State" asynchronously — a kill inside that window used to leave
 * sealed files nothing could open, stranding everything sealed with them
 * (conversations, settings, the account). Every seal site awaits this before
 * writing, so a file only exists once its wrapper can be opened again. Waits
 * at most 20 seconds, then lets the write through: not sealing at all is
 * worse. Other platforms keep the key in the OS credential store and have
 * nothing to wait for.
 */
export function sealDurable(): Promise<void> {
  // No credential wrapper (tests, or a host where sealing is off) means no
  // OS-side key to wait for.
  if (plaintext || safeStorage === undefined) return Promise.resolve();
  durable ??= (async () => {
    if (!safeStorage.isEncryptionAvailable()) return;
    safeStorage.encryptString("probe"); // first use creates the OS-side key
    // Only Windows stashes the wrapper key inside "Local State". On macOS the
    // Keychain and on Linux the secret store hold it before encryptString
    // returns, so polling the file there just stalls a save for 20 seconds.
    if (process.platform !== "win32") return;
    const deadline = Date.now() + 20_000;
    while (!(await wrapperKeyOnDisk())) {
      if (Date.now() >= deadline) {
        console.error(
          "The OS credential store has not persisted its key; sealed files may not survive a kill.",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  })();
  return durable;
}
