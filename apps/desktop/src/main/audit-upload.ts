import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { Outbox, OutboxRefused } from "@kaelvik/agent-runtime";
import type { AuditEvent, AuditUpload } from "@kaelvik/protocol";

interface Progress {
  /** Random identifier of this installation. */
  device: string;
  /** Identifies the log file the offset belongs to. */
  log: string;
  /** Everything before this byte has been accepted by the server. */
  offset: number;
}

/** How much of the log is read per pass; anything beyond waits for the next. */
const CHUNK = 256 * 1024;
const BATCH = 200;

export const Refused = OutboxRefused;
export type Refused = OutboxRefused;

/**
 * Sends the security core's audit log to the control plane, in order, each
 * record exactly once. Progress is only moved forward after the server has
 * accepted a batch, and each record is identified by where it sits in the
 * log, so a batch that is sent again after a failure is not stored twice.
 * The recovery semantics live in `Outbox` — shared with the replay uploader.
 */
export class AuditUploader extends Outbox<Progress> {
  readonly #log: string;
  readonly #send: (upload: AuditUpload) => Promise<void>;
  readonly #history: boolean;

  /**
   * `send` delivers one batch and resolves once the server has accepted it.
   * It should throw `Refused` when the server will not take these records
   * however often they are sent, and anything else when it is worth retrying.
   *
   * With `history: false`, the first ever pass sends nothing and only marks
   * the place: what was recorded before uploading began stays on this machine.
   */
  constructor(
    logFile: string,
    stateFile: string,
    send: (upload: AuditUpload) => Promise<void>,
    options: { history?: boolean } = {},
  ) {
    super(stateFile);
    this.#history = options.history ?? true;
    this.#log = logFile;
    this.#send = send;
  }

  async #progress(): Promise<Progress & { fresh?: true }> {
    const { progress, fresh } = await this.loadProgress(
      (saved) =>
        typeof saved.device === "string" &&
        typeof saved.log === "string" &&
        typeof saved.offset === "number"
          ? { device: saved.device, log: saved.log, offset: saved.offset }
          : undefined,
      () => ({ device: randomUUID(), log: randomUUID(), offset: 0 }),
    );
    return { ...progress, ...(fresh ? { fresh } : {}) };
  }

  protected async pass(): Promise<number> {
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(this.#log, "r");
    } catch {
      return 0;
    }
    try {
      const { fresh, ...loaded } = await this.#progress();
      let progress: Progress = loaded;
      const { size } = await file.stat();
      if (fresh === true && !this.#history) {
        await this.saveProgress({ ...progress, offset: size });
        return 0;
      }
      if (size < progress.offset) {
        // The log was replaced: positions start again, under a new name so they are not confused with the old ones.
        progress = { device: progress.device, log: randomUUID(), offset: 0 };
      }
      let sent = 0;
      let refused: unknown;
      while (progress.offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK, size - progress.offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, progress.offset);
        // Only whole lines are sent; a line still being written waits for the next pass.
        const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
        if (end < 0) break;
        const events: AuditEvent[] = [];
        let start = 0;
        while (start <= end) {
          const next = buffer.indexOf(0x0a, start);
          const event = parse(
            buffer.subarray(start, next).toString("utf8"),
            progress.offset + start,
          );
          if (event !== undefined) events.push(event);
          start = next + 1;
        }
        sent += await this.sendBatches(
          events,
          BATCH,
          (batch) => this.#send({ device: progress.device, log: progress.log, events: batch }),
          (_batch, error) => {
            refused ??= error;
          },
        );
        progress = { ...progress, offset: progress.offset + end + 1 };
        await this.saveProgress(progress);
      }
      // A skipped batch is records nobody will ever see on the control plane;
      // it must be loud, not a line in a state file.
      if (refused !== undefined) {
        throw new OutboxRefused(
          `the control plane refused audit records permanently; they are lost there: ${refused instanceof Error ? refused.message : String(refused)}`,
        );
      }
      return sent;
    } finally {
      await file.close();
    }
  }
}

function parse(line: string, seq: number): AuditEvent | undefined {
  if (line.trim() === "") return undefined;
  try {
    const entry = JSON.parse(line) as Record<string, unknown>;
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    return {
      seq,
      ts: typeof entry.ts === "number" ? entry.ts : 0,
      tool: text(entry.tool),
      target: text(entry.target),
      decision: text(entry.decision),
      // The control plane's record has no column for it; a subagent's records say so in the detail.
      detail:
        text(entry.agent) === ""
          ? text(entry.detail)
          : `[subagent ${text(entry.agent)}] ${text(entry.detail)}`.trimEnd(),
      project: text(entry.project),
      actor: text(entry.actor),
    };
  } catch {
    return undefined;
  }
}
