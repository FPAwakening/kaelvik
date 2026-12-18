import type { AssistantPart, Message, ToolCallPart, Usage } from "@kaelvik/engine";
import type { ReplayFrame, ReplayUpload } from "@kaelvik/protocol";
import type { CoreGateway, StoredFrame } from "./core-gateway.js";
import { Outbox, OutboxRefused } from "./outbox.js";

interface Progress {
  /** Per conversation: the sequence to resume from. Absent means nothing sent yet. */
  conversations: Record<string, number>;
  /** When recording began for this store. Conversations untouched since then never upload. */
  since?: number;
  /**
   * Conversations the control plane has refused a batch of. The stream must be
   * contiguous there, so the skipped batch is a permanent gap: nothing of the
   * conversation can ever be accepted again, and offering it would only repeat
   * the refusal. Kept out of every later pass; the refusal itself is surfaced.
   */
  dead?: Record<string, true>;
}

/** A text body beyond this is cut, and the frame says so. */
const CAP_TEXT = 16 * 1024;
/** Tool call arguments beyond this are cut the same way. */
const CAP_ARGUMENTS = 8 * 1024;
/**
 * All of one frame's parts together stay under this: the control plane turns
 * frames away past its own ceiling, and a refused frame is a permanent gap in
 * a stream that must be contiguous — the conversation would never upload
 * again. Well under that ceiling so encoding differences cannot straddle it.
 */
const CAP_FRAME_PARTS = 48 * 1024;
const BATCH = 100;

export const Refused = OutboxRefused;
export type Refused = OutboxRefused;

function cap(text: string, limit: number): { text: string; truncated: boolean } {
  return text.length <= limit
    ? { text, truncated: false }
    : { text: text.slice(0, limit), truncated: true };
}

/**
 * Maps one verified store record to a replay frame. Host-internal records
 * (checkpoints) cross as contentless placeholders rather than being dropped:
 * the server verifies the stream is contiguous in seq, and a dropped record
 * would read there as a gap — the alarm the ADR reserves for tampering.
 * Bodies are bounded: replay rebuilds what happened, it is not a byte-for-byte
 * forensic image — that stays in the encrypted store on this machine.
 */
export function frame(record: StoredFrame): ReplayFrame {
  const body = record.body as Record<string, unknown>;
  const placeholder = { seq: record.seq, kind: "system_note", body: { note: "internal" } };
  switch (record.kind) {
    case "meta":
      return {
        seq: record.seq,
        kind: "system_note",
        body: {
          note: "began",
          title: typeof body.title === "string" ? body.title.slice(0, 1024) : "",
        },
      };
    case "truncate":
      return {
        seq: record.seq,
        kind: "system_note",
        body: { note: "rewound", length: typeof body.length === "number" ? body.length : 0 },
      };
    case "message": {
      const role = body.role;
      if (role === "user") {
        const text = cap(typeof body.content === "string" ? body.content : "", CAP_TEXT);
        return {
          seq: record.seq,
          kind: "user",
          body: {
            ...text,
            images: Array.isArray(body.images) ? body.images.length : 0,
          },
        };
      }
      if (role === "assistant") {
        const parts: Record<string, unknown>[] = [];
        let total = 0;
        let omitted = 0;
        for (const part of Array.isArray(body.content) ? body.content : []) {
          const piece = part as Record<string, unknown>;
          let mapped: Record<string, unknown>;
          if (piece.type === "text") {
            mapped = {
              type: "text",
              ...cap(typeof piece.text === "string" ? piece.text : "", CAP_TEXT),
            };
          } else if (piece.type === "tool_call") {
            const args = cap(
              typeof piece.arguments === "string"
                ? piece.arguments
                : JSON.stringify(piece.arguments ?? ""),
              CAP_ARGUMENTS,
            );
            mapped = { type: "tool_call", id: piece.id, name: piece.name, ...args };
          } else if (piece.type === "thinking") {
            mapped = {
              type: "thinking",
              ...cap(typeof piece.text === "string" ? piece.text : "", CAP_TEXT),
            };
          } else {
            mapped = piece;
          }
          // A turn dense in tool calls would otherwise add up past the control
          // plane's frame ceiling; what does not fit whole is omitted, not cut
          // mid-call, and the omission is on the record.
          const size = JSON.stringify(mapped).length;
          if (total + size > CAP_FRAME_PARTS) {
            omitted += 1;
            continue;
          }
          total += size;
          parts.push(mapped);
        }
        if (omitted > 0) {
          parts.push({
            type: "text",
            text: `[${omitted} further part(s) of this reply do not fit a replay frame and are omitted]`,
            truncated: true,
          });
        }
        return { seq: record.seq, kind: "assistant", body: { parts } };
      }
      if (role === "tool") {
        const text = cap(typeof body.content === "string" ? body.content : "", CAP_TEXT);
        return {
          seq: record.seq,
          kind: "tool_result",
          body: {
            toolName: typeof body.toolName === "string" ? body.toolName : "",
            ...(typeof body.toolCallId === "string" && body.toolCallId !== ""
              ? { toolCallId: body.toolCallId }
              : {}),
            isError: body.isError === true,
            images: Array.isArray(body.images) ? body.images.length : 0,
            ...text,
          },
        };
      }
      return placeholder;
    }
    default:
      return placeholder;
  }
}

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

/**
 * Rebuilds the model-visible transcript a replay stream carries (ADR 0068).
 * Replay is deliberately lossy: images, usage, stop reasons and provider wire
 * state never cross, and long text may already have been capped. What can be
 * reconstructed faithfully is the sequence of user text, assistant text/tool
 * calls and the tool results answering them; anything else is skipped rather
 * than invented.
 */
export function messagesFromReplay(frames: readonly ReplayFrame[]): Message[] {
  const out: Message[] = [];
  /** Where each logical stored message landed in `out`; -1 when it cannot be reconstructed. Rewind lengths count even those. */
  const positions: number[] = [];
  /** Tool call ids whose results have not appeared yet, in call order; old streams did not carry the id on results. */
  const open: string[] = [];
  const answer = (id: string): void => {
    const at = open.indexOf(id);
    if (at >= 0) open.splice(at, 1);
  };
  const syncOpen = (): void => {
    const answered = new Set(
      out.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : [])),
    );
    open.length = 0;
    for (const message of out) {
      if (message.role !== "assistant") continue;
      for (const part of message.content) {
        if (part.type === "tool_call" && !answered.has(part.id)) open.push(part.id);
      }
    }
  };
  for (const frame of frames) {
    const body = frame.body as Record<string, unknown> | null;
    if (typeof body !== "object" || body === null) continue;
    // The store is append-only: rewinding is a later record naming how many
    // logical messages survive. A continuation must not resurrect the branch
    // that was abandoned before that record.
    if (
      frame.kind === "system_note" &&
      body.note === "rewound" &&
      typeof body.length === "number"
    ) {
      const keep = Math.min(Math.max(0, body.length), positions.length);
      out.length = positions.slice(0, keep).filter((position) => position >= 0).length;
      positions.length = keep;
      syncOpen();
      continue;
    }
    if (frame.kind === "user") {
      if (typeof body.text === "string") {
        positions.push(out.length);
        out.push({ role: "user", content: body.text });
      } else {
        positions.push(-1);
      }
      continue;
    }
    if (frame.kind === "assistant" && Array.isArray(body.parts)) {
      const parts: AssistantPart[] = [];
      for (const value of body.parts) {
        const piece = value as Record<string, unknown>;
        if (piece.type === "text" && typeof piece.text === "string") {
          parts.push({ type: "text", text: piece.text });
          continue;
        }
        if (piece.type !== "tool_call" || typeof piece.name !== "string" || piece.name === "") {
          continue;
        }
        const id =
          typeof piece.id === "string" && piece.id !== ""
            ? piece.id
            : `replay-${frame.seq}-${parts.length}`;
        const raw = typeof piece.text === "string" ? piece.text : "";
        let args: ToolCallPart["arguments"] = {};
        let invalid: string | undefined;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            args = parsed as ToolCallPart["arguments"];
          } else {
            invalid = raw;
          }
        } catch {
          invalid = raw;
        }
        const call: ToolCallPart = {
          type: "tool_call",
          id,
          name: piece.name,
          arguments: args,
          ...(invalid === undefined || invalid === "" ? {} : { invalidArguments: invalid }),
        };
        parts.push(call);
        open.push(id);
      }
      // Reasoning cannot be echoed faithfully without provider wire state, so it is context for people, not part of the rebuilt model transcript.
      if (parts.length > 0) {
        positions.push(out.length);
        out.push({
          role: "assistant",
          content: parts,
          stopReason: parts.some((part) => part.type === "tool_call") ? "tool_calls" : "end",
          usage: { ...NO_USAGE },
        });
      } else {
        positions.push(-1);
      }
      continue;
    }
    if (frame.kind === "assistant") {
      positions.push(-1);
      continue;
    }
    if (frame.kind === "tool_result" && typeof body.text === "string") {
      const explicit =
        typeof body.toolCallId === "string" && body.toolCallId !== "" ? body.toolCallId : undefined;
      if (explicit !== undefined && !open.includes(explicit)) {
        positions.push(-1);
        continue;
      }
      const id = explicit ?? open.shift();
      if (id === undefined) {
        positions.push(-1);
        continue;
      }
      answer(id);
      positions.push(out.length);
      out.push({
        role: "tool",
        toolCallId: id,
        toolName: typeof body.toolName === "string" ? body.toolName : "",
        content: body.text,
        isError: body.isError === true,
      });
      continue;
    }
    if (frame.kind === "tool_result") positions.push(-1);
  }
  return out;
}

/**
 * Sends the verified record stream of a core's conversations to the control
 * plane, in order, each record exactly once — the replay counterpart of the
 * audit uploader, with which it shares the recovery semantics (`Outbox`). The
 * core answers `sessions.tail` only with records whose encryption opened, so
 * what enters the queue inherits the store's position binding; a record that
 * does not open fails the pass, which is the alarm.
 *
 * Progress moves forward only after the server has accepted a batch, so a
 * batch sent again after a crash is a duplicate the server can drop by
 * (conversation, seq), never a gap.
 */
export class ReplayUploader extends Outbox<Progress> {
  readonly #core: () => CoreGateway | undefined;
  readonly #send: (upload: ReplayUpload) => Promise<void>;

  /**
   * `send` delivers one conversation's batch and resolves once the server has
   * accepted it. It should throw `Refused` when the server will not take these
   * frames however often they are sent, and anything else when retrying helps.
   */
  constructor(
    core: () => CoreGateway | undefined,
    stateFile: string,
    send: (upload: ReplayUpload) => Promise<void>,
    now: () => number = Date.now,
  ) {
    super(stateFile);
    this.#core = core;
    this.#send = send;
    // The uploader comes into being because recording is on, so its birth is
    // the earliest moment recording can have begun for this store: anything
    // last touched before it predates the regime. The first pass would be too
    // late a line — a short session that already finished would read as
    // pre-recording and never upload.
    this.#since = now();
  }

  readonly #since: number;

  /** The repository this core's workspace is, resolved once — it does not change while the workspace lives. */
  #project: string | undefined;

  protected async pass(): Promise<number> {
    const core = this.#core();
    if (core === undefined) return 0;
    if (this.#project === undefined) {
      // The tag routes who may watch on the control plane (ADR 0027); a core
      // that cannot answer yet is tried again on the next pass.
      try {
        this.#project = (await core.policy()).repository ?? "";
      } catch {
        // Not resolved yet.
      }
    }
    const project = this.#project ?? "";
    const sessions = await core.listSessions().catch(() => []);
    const { progress } = await this.loadProgress(
      (saved) =>
        saved.conversations !== undefined && typeof saved.conversations === "object"
          ? {
              conversations: { ...(saved.conversations as Record<string, number>) },
              ...(typeof saved.since === "number" ? { since: saved.since } : {}),
              ...(saved.dead !== undefined && typeof saved.dead === "object"
                ? { dead: { ...(saved.dead as Record<string, true>) } }
                : {}),
            }
          : undefined,
      () => ({ conversations: {} }),
    );
    // Recording is no reason to ship the past: a conversation nobody has
    // touched since recording began stays local, whatever it holds. One still
    // being used under the recording regime uploads whole — half a transcript
    // would misread as the work itself, and going on with it is visible work.
    if (progress.since === undefined) {
      progress.since = this.#since;
      await this.saveProgress(progress);
    }
    const since = progress.since;
    let sent = 0;
    let refused: unknown;
    for (const session of sessions) {
      if (progress.dead?.[session.id] === true) continue;
      if (progress.conversations[session.id] === undefined && session.updatedAt < since) {
        continue;
      }
      let from = progress.conversations[session.id] ?? 0;
      // Pages follow one another until the stream is caught up; a failure in
      // one conversation does not stop the others.
      try {
        for (;;) {
          const tail = await core.tailSession(session.id, from, BATCH * 2);
          const frames = tail.frames.map((record) => frame(record));
          sent += await this.sendBatches(
            frames,
            BATCH,
            (batch) =>
              this.#send({
                conversation: session.id,
                ...(project === "" ? {} : { project }),
                frames: batch,
              }),
            (_batch, error) => {
              refused ??= error;
              // The skipped batch is a gap in the stream the control plane
              // must hold contiguous: this conversation can never upload
              // again, so it leaves every later pass instead of refusing forever.
              progress.dead = { ...progress.dead, [session.id]: true };
            },
          );
          from = tail.next;
          progress.conversations[session.id] = from;
          await this.saveProgress(progress);
          if (!tail.more) break;
        }
      } catch {
        // The conversation may be locked, gone, or mid-write; the next pass retries from the saved cursor.
      }
    }
    if (refused !== undefined) {
      throw new OutboxRefused(
        `the control plane refused frames permanently; the conversation they break stops uploading: ${refused instanceof Error ? refused.message : String(refused)}`,
      );
    }
    return sent;
  }
}
