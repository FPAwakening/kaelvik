import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Checkpoint, Message } from "@kaelvik/engine";
import { safeStorage } from "electron";
import type { SessionSummary } from "../shared.js";

export interface StoredSession {
  id: string;
  revision?: number;
  title: string;
  workspace: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  /** Where the model's view of this conversation starts; absent until it has been summarized. */
  checkpoint?: Checkpoint;
  /** The conversation this one branched from, and how much of it was kept. */
  parent?: string;
  fork?: number;
}

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Conversations as earlier versions stored them: one whole file each. Kept
 * only to read them so they can be moved into the security core's store.
 *
 * Conversations at rest. Each one is a file encrypted with a key that the
 * operating system's credential store holds for the signed-in user, so the
 * files are unreadable when copied to another account or machine.
 */
export class SessionStore {
  readonly #dir: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** False where the OS offers no credential store; nothing is written then, rather than writing plain text. */
  get available(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  async load(id: string): Promise<StoredSession | undefined> {
    if (!this.available || !ID.test(id)) return undefined;
    try {
      return JSON.parse(safeStorage.decryptString(await readFile(this.#path(id)))) as StoredSession;
    } catch {
      return undefined;
    }
  }

  /** Most recently used first. */
  async list(workspace: string): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch {
      return [];
    }
    const ids = names.filter((name) => name.endsWith(".bin")).map((name) => name.slice(0, -4));
    const sessions = await Promise.all(ids.map((id) => this.load(id)));
    return sessions
      .flatMap((session) => (session?.workspace === workspace ? [session] : []))
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async remove(id: string): Promise<void> {
    if (!ID.test(id)) return;
    await this.#queue;
    await rm(this.#path(id), { force: true });
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.bin`);
  }
}
