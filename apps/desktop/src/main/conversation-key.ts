import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** The operating system's credential store, as far as the conversation key needs it. */
export interface KeySealer {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(sealed: Buffer): string;
  /** Resolves once the OS-side wrapping key is itself on disk. */
  durable(): Promise<void>;
}

export interface ConversationKey {
  key: string;
  /**
   * Whether the key is on disk, wrapped. A key read from its file already is.
   * A new one is usable in memory at once, but nothing may be written under
   * it before this settles true: a kill in between would leave records no
   * key opens. False means it could not be kept at all.
   */
  persisted: Promise<boolean>;
}

const KEY = /^[0-9a-f]{64}$/;

/**
 * The key conversations are encrypted with. It is random, made once, and kept
 * wrapped by the operating system's credential store; the core holds it only
 * in memory. Where there is no credential store, nothing is stored at all.
 */
export async function conversationKey(
  file: string,
  sealer: KeySealer,
): Promise<ConversationKey | undefined> {
  if (!sealer.available()) return undefined;
  let wrapped: Buffer | undefined;
  try {
    wrapped = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  if (wrapped !== undefined) {
    try {
      const key = sealer.decrypt(wrapped);
      if (KEY.test(key)) return { key, persisted: Promise.resolve(true) };
    } catch {
      // Falls through to the refusal below.
    }
    // A key exists but cannot be opened, for example after the files were copied from another
    // account. Making a new one would strand every conversation written under the old one, so
    // nothing is stored until the person sorts it out.
    console.error(
      `The conversation key at ${file} cannot be opened; conversations are not being stored.`,
    );
    return undefined;
  }
  const key = randomBytes(32).toString("hex");
  const sealed = sealer.encrypt(key);
  const persisted = (async () => {
    // A wrapped file only helps if the OS-side wrapping key itself is on disk:
    // Chromium flushes it to "Local State" asynchronously on first use, and a
    // kill inside that window used to strand everything sealed so far.
    await sealer.durable();
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(file, sealed, { flag: "wx" });
      return true;
    } catch {
      // "wx": a key file appeared in the meantime. Only the same key is this one kept.
      try {
        return sealer.decrypt(await readFile(file)) === key;
      } catch {
        return false;
      }
    }
  })().catch(() => false);
  return { key, persisted };
}
