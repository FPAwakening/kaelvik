import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** The server will not take this batch however often it is sent: skip it and keep the rest moving. */
export class OutboxRefused extends Error {}

/**
 * The recovery semantics every offline upload queue shares — the audit log and
 * the session replay used to carry a copy each, and any divergence between the
 * copies could leave "audited but not replayed" (or the reverse) after a
 * boundary bug. Both now inherit this one implementation:
 *
 * - progress on disk moves forward only after the server has accepted what it
 *   covers, so a crash mid-flight resends at most a batch — a duplicate the
 *   server drops — and never a gap;
 * - a batch the server refuses for good (`OutboxRefused`) is skipped rather
 *   than blocking everything after it;
 * - `flush()` calls made while a pass flies share it;
 * - the state file is replaced atomically: a crash leaves the old one, never a
 *   torn one.
 *
 * Subclasses supply only what differs: where the new items come from and how a
 * batch is wrapped for the wire (`pass`), plus the progress shape.
 */
export abstract class Outbox<TProgress> {
  readonly #state: string;
  #busy: Promise<number> | undefined;

  constructor(stateFile: string) {
    this.#state = stateFile;
  }

  /**
   * The saved progress, validated by `read`; `fresh` supplies the starting
   * value when the file is absent or unreadable, and the result says so.
   */
  protected async loadProgress(
    read: (saved: Record<string, unknown>) => TProgress | undefined,
    fresh: () => TProgress,
  ): Promise<{ progress: TProgress; fresh: boolean }> {
    try {
      const saved = JSON.parse(await readFile(this.#state, "utf8")) as Record<string, unknown>;
      const parsed = read(saved);
      if (parsed !== undefined) return { progress: parsed, fresh: false };
    } catch {
      // First run or an unreadable file: start from `fresh`.
    }
    return { progress: fresh(), fresh: true };
  }

  /** Replaces the state file atomically: a crash can leave the old file, never a torn one. */
  protected async saveProgress(progress: TProgress): Promise<void> {
    await mkdir(dirname(this.#state), { recursive: true });
    await writeFile(`${this.#state}.tmp`, JSON.stringify(progress));
    await rename(`${this.#state}.tmp`, this.#state);
  }

  /**
   * Sends `items` in slices of `batch`, in order; a refused slice is skipped,
   * not fatal — progress may then cover items that never arrived, which the
   * caller accepts by rethrowing only what is worth retrying. Returns how many
   * items went. `onRefused` hears each skip once: a silent skip is data loss
   * nobody would ever learn of, so callers surface it.
   */
  protected async sendBatches<T>(
    items: T[],
    batch: number,
    send: (items: T[]) => Promise<void>,
    onRefused?: (items: T[], error: unknown) => void,
  ): Promise<number> {
    let sent = 0;
    for (let index = 0; index < items.length; index += batch) {
      const slice = items.slice(index, index + batch);
      try {
        await send(slice);
      } catch (error) {
        // Records the server will never take are skipped rather than blocking everything after them.
        if (!(error instanceof OutboxRefused)) throw error;
        onRefused?.(slice, error);
      }
      sent += slice.length;
    }
    return sent;
  }

  /** Sends what has been written since last time. Returns how many items went. Calls made meanwhile share the pass. */
  flush(): Promise<number> {
    this.#busy ??= this.pass().finally(() => {
      this.#busy = undefined;
    });
    return this.#busy;
  }

  /** Waits out any pass already flying, then runs one that starts after it. Shutdown callers use this after the writes have stopped. */
  async drain(): Promise<number> {
    await this.flush().catch(() => 0);
    return this.flush();
  }

  /**
   * One upload pass: read the new items, send them through `sendBatches`, and
   * persist progress after the server has accepted what the progress covers.
   */
  protected abstract pass(): Promise<number>;
}
