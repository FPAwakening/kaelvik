import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReplayFrame, ReplayUpload, SessionUser } from "@kaelvik/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AuditService } from "./audit.service.js";
import type { Database } from "./database.js";
import type { Kms } from "./kms.js";
import { replayFrames, replayKeys } from "./schema.js";

/**
 * Session replay at rest (ADR 0027). Frames arrive as plaintext over TLS —
 * the desktop's uploader sends them only while the signed policy asks — and
 * are encrypted here before they rest: one AES-256 data key per conversation
 * (DEK), each wrapped by the server's key-encrypting key (KEK). The KEK
 * lives in a file next to the database, never in it, so a database snapshot
 * or backup alone does not open the company's conversations.
 *
 * Integrity: the digest of every plaintext frame is stored alongside its
 * ciphertext. The desktop only ever sends a contiguous stream forward, so
 * the same seq arriving again with the same digest is a harmless retry and
 * with a different digest is a fork — refused, because a well-behaved
 * uploader cannot produce one. A gap in seq is refused the same way.
 */

/** Canonical JSON: object keys sorted at every depth, so a digest does not depend on how a producer happened to order them. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The digest stored next to each frame: what the plaintext was, without keeping it. */
export function frameDigest(frame: ReplayFrame): string {
  return createHash("sha256")
    .update(canonical([frame.seq, frame.kind, frame.body]))
    .digest("hex");
}

/** One frame may carry at most this much canonical body; the desktop caps tighter, this is the untrusted-input ceiling. */
const CAP_BODY = 64 * 1024;

function aad(conversation: string, seq: number): Buffer {
  return Buffer.from(`replay-frame\n${conversation}\n${seq}`, "utf8");
}

/** The key-encrypting key, generated on first use and kept in a file outside the database. */
export class ReplayKek {
  readonly #key: Buffer;

  private constructor(key: Buffer) {
    this.#key = key;
  }

  /**
   * Loads the key from `dataDir`, creating it on first start. Without a
   * directory the key lasts only as long as the process. With a `kms`
   * (FR-DS-03) the file on disk only ever holds the blob the service
   * wrapped — the plaintext key never rests locally, so when the service
   * is told to refuse, starting again finds nothing usable: that refusal
   * is the remote revocation, and it fails closed.
   */
  static async open(dataDir: string | undefined, kms?: Kms): Promise<ReplayKek> {
    if (dataDir === undefined) return new ReplayKek(randomBytes(32));
    const path = join(dataDir, "replay-kek.key");
    let raw: string | undefined;
    try {
      raw = (await readFile(path, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== ENOENT()) throw error;
    }
    if (raw !== undefined) {
      // Two forms live here: {"v":1,"wrapped":...} the KMS sealed, and the
      // bare base64 key written before a KMS was configured.
      let held: { v?: unknown; wrapped?: unknown } | undefined;
      try {
        held = JSON.parse(raw) as { v?: unknown; wrapped?: unknown };
      } catch {
        held = undefined;
      }
      if (held !== undefined) {
        if (held.v === 1 && typeof held.wrapped === "string") {
          if (kms === undefined) {
            throw new Error("replay-kek.key is KMS-wrapped but no KAELVIK_KMS_* is configured");
          }
          return new ReplayKek(await kms.unwrap(held.wrapped));
        }
        throw new Error("replay-kek.key does not hold a key");
      }
      const key = Buffer.from(raw, "base64");
      if (key.length !== 32) throw new Error("replay-kek.key does not hold a 32-byte key");
      if (kms !== undefined) {
        // Migrate: after this the plaintext never rests on disk again.
        const sealed = await kms.wrap(key);
        await writeFile(`${path}.tmp`, JSON.stringify({ v: 1, wrapped: sealed }), {
          mode: 0o600,
        });
        await rename(`${path}.tmp`, path);
      }
      return new ReplayKek(key);
    }
    const key = randomBytes(32);
    await mkdir(dataDir, { recursive: true });
    if (kms !== undefined) {
      const sealed = await kms.wrap(key);
      // "wx": never replace a key that appeared in the meantime - everything wrapped under it would be unrecoverable.
      await writeFile(path, JSON.stringify({ v: 1, wrapped: sealed }), {
        mode: 0o600,
        flag: "wx",
      });
    } else {
      await writeFile(path, key.toString("base64"), { mode: 0o600, flag: "wx" });
    }
    return new ReplayKek(key);
  }

  /** Wraps a conversation's data key for storage. */
  wrap(dek: Buffer): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    const sealed = Buffer.concat([cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
    return `${nonce.toString("base64")}.${sealed.toString("base64")}`;
  }

  /** Opens a wrapped data key; anything that does not decrypt is not a key this server wrapped. */
  unwrap(wrapped: string): Buffer {
    const parts = wrapped.split(".").map((part) => Buffer.from(part, "base64"));
    const nonce = parts[0];
    const sealed = parts[1];
    if (nonce === undefined || sealed === undefined || nonce.length !== 12 || sealed.length <= 16) {
      throw new Error("a wrapped key does not have the shape this server wraps");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]);
  }
}

function ENOENT(): string {
  return "ENOENT";
}

/** Rejection reasons the uploader treats as permanent: resending these frames will never help. */
export class ReplayRefusal extends Error {}

export class ReplayService {
  readonly #db: Database;
  readonly #kek: ReplayKek;
  readonly #audit: AuditService;

  constructor(db: Database, kek: ReplayKek, audit: AuditService) {
    this.#db = db;
    this.#kek = kek;
    this.#audit = audit;
  }

  /**
   * Puts a refused upload on the audit chain: the stream it broke stops here,
   * and an administrator looking at the audit otherwise has no way to know the
   * recording is incomplete. The reason is clipped the way every detail is.
   */
  async noteRefusal(
    org: string,
    login: string,
    conversation: string,
    reason: string,
  ): Promise<void> {
    await this.#audit.record(org, login, {
      tool: "replay",
      target: conversation.slice(0, 200),
      decision: "refused",
      detail: reason.slice(0, 500),
    });
  }

  /**
   * Removes frames received before `cutoff`, recording the pruning in the
   * audit chain first (ADR 0027 defers to ADR 0025's semantics: mark, then
   * delete through the owner role). Replay rows are not a hash chain, so
   * there is no prefix problem — time alone decides. Frames that arrived
   * recently stay however old the conversation, because receipt is the only
   * honest clock the control plane has: frames carry no timestamps.
   */
  async prune(org: string, cutoff: Date, retentionDays: number): Promise<number> {
    const [counted] = await this.#db.within(org, async (db) => {
      return db
        .select({ count: sql<number>`count(*)` })
        .from(replayFrames)
        .where(sql`${replayFrames.orgId} = ${org} and ${replayFrames.receivedAt} < ${cutoff}`);
    });
    const count = Number(counted?.count ?? 0);
    if (count === 0) return 0;
    await this.#audit.record(org, "control-plane", {
      tool: "replay",
      target: "frames",
      decision: "pruned",
      detail: `${count} frames received before ${cutoff.toISOString().slice(0, 10)} removed under ${retentionDays}-day retention`,
    });
    return this.#db.pruneReplayFrames(org, cutoff);
  }

  /**
   * Stores the frames of one upload not already held. Answer counts mirror
   * the audit uploader's: accepted are new, duplicates were already held.
   * Forks and gaps throw `ReplayRefusal` — the uploader stops offering them.
   */
  append(
    org: string,
    uploader: SessionUser,
    upload: ReplayUpload,
  ): Promise<{ accepted: number; duplicates: number }> {
    const conversation = upload.conversation;
    return this.#db.within(org, async (db) => {
      const frames = [...upload.frames].sort((a, b) => a.seq - b.seq);
      for (const frame of frames) {
        if (canonical(frame.body).length > CAP_BODY) {
          throw new ReplayRefusal(`frame ${frame.seq} carries more than a frame may`);
        }
      }

      // The conversation's key row doubles as its existence record; creating
      // it inside the same transaction as the first frames keeps the two atomic.
      let [keyRow] = await db
        .select()
        .from(replayKeys)
        .where(and(eq(replayKeys.orgId, org), eq(replayKeys.conversation, conversation)));
      const firstSeq = frames[0]?.seq ?? 0;
      if (keyRow === undefined) {
        if (firstSeq !== 0) {
          throw new ReplayRefusal(
            `a conversation's stream begins at seq 0, not ${firstSeq} — the gap is the alarm`,
          );
        }
        const dek = randomBytes(32);
        const wrapped = this.#kek.wrap(dek);
        const project = (upload.project ?? "").slice(0, 200);
        await db.insert(replayKeys).values({
          orgId: org,
          conversation,
          wrappedDek: wrapped,
          createdBy: uploader.login,
          project,
        });
        keyRow = {
          orgId: org,
          conversation,
          wrappedDek: wrapped,
          createdBy: uploader.login,
          createdAt: new Date(),
          project,
        };
      }
      // A conversation stream has one writer. Maintainers may watch it under
      // the permission model, but letting anyone who can guess or learn the id
      // append frames would make the stream's authorship meaningless.
      if (keyRow.createdBy !== uploader.login) {
        throw new ReplayRefusal(
          `conversation ${conversation} belongs to ${keyRow.createdBy}; only its uploader may continue it`,
        );
      }
      const dek = this.#kek.unwrap(keyRow.wrappedDek);

      const held = await db
        .select({ seq: replayFrames.seq, digest: replayFrames.digest })
        .from(replayFrames)
        .where(
          and(
            eq(replayFrames.orgId, org),
            eq(replayFrames.conversation, conversation),
            inArray(
              replayFrames.seq,
              frames.map((frame) => frame.seq),
            ),
          ),
        );
      const known = new Map(held.map((row) => [row.seq, row.digest]));

      const [tip] = await db
        .select({ max: sql<number>`coalesce(max(seq), -1)` })
        .from(replayFrames)
        .where(and(eq(replayFrames.orgId, org), eq(replayFrames.conversation, conversation)));
      let next = Number(tip?.max ?? -1) + 1;

      const rows = [];
      let duplicates = 0;
      for (const frame of frames) {
        const digest = frameDigest(frame);
        const existing = known.get(frame.seq);
        if (existing !== undefined) {
          if (existing !== digest) {
            throw new ReplayRefusal(
              `frame ${frame.seq} of ${conversation} differs from what is held — the fork is the alarm`,
            );
          }
          duplicates += 1;
          continue;
        }
        if (frame.seq !== next) {
          throw new ReplayRefusal(
            `frame ${frame.seq} of ${conversation} skips past ${next} — the gap is the alarm`,
          );
        }
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", dek, nonce);
        cipher.setAAD(aad(conversation, frame.seq));
        const plaintext = Buffer.from(canonical(frame.body), "utf8");
        const sealed = Buffer.concat([
          cipher.update(plaintext),
          cipher.final(),
          cipher.getAuthTag(),
        ]);
        rows.push({
          orgId: org,
          conversation,
          seq: frame.seq,
          kind: frame.kind.slice(0, 40),
          digest,
          nonce: nonce.toString("base64"),
          ciphertext: sealed.toString("base64"),
          uploadedBy: uploader.login,
        });
        next += 1;
      }
      if (rows.length > 0) await db.insert(replayFrames).values(rows);
      return { accepted: rows.length, duplicates };
    });
  }

  /**
   * Every conversation held, with frame counts but never content, newest
   * first. Permission filtering is the caller's — this answers metadata only.
   */
  list(org: string): Promise<ReplaySummary[]> {
    return this.#db.within(org, async (db) => {
      const rows = (await db.execute(sql`
        select k.conversation, k.project, k.created_by as owner,
               count(f.seq)::int as frames,
               min(f.received_at) as first_received_at,
               max(f.received_at) as last_received_at
        from replay_keys k
        join replay_frames f on f.org_id = k.org_id and f.conversation = k.conversation
        where k.org_id = ${org}
        group by k.conversation, k.project, k.created_by
        order by max(f.received_at) desc
      `)) as unknown as {
        rows: {
          conversation: string;
          project: string;
          owner: string;
          frames: number;
          first_received_at: Date;
          last_received_at: Date;
        }[];
      };
      const list = Array.isArray(rows) ? rows : rows.rows;
      return list.map((row) => ({
        conversation: row.conversation,
        project: row.project,
        owner: row.owner,
        frames: row.frames,
        firstReceivedAt: new Date(row.first_received_at).toISOString(),
        lastReceivedAt: new Date(row.last_received_at).toISOString(),
      }));
    });
  }

  /** The one conversation's key row, or undefined when nothing of it is held. */
  keyOf(
    org: string,
    conversation: string,
  ): Promise<{ createdBy: string; project: string } | undefined> {
    return this.#db.within(org, async (db) => {
      const [row] = await db
        .select({ createdBy: replayKeys.createdBy, project: replayKeys.project })
        .from(replayKeys)
        .where(and(eq(replayKeys.orgId, org), eq(replayKeys.conversation, conversation)));
      return row;
    });
  }

  /**
   * The distinct frame uploaders of one conversation. New streams may only
   * ever have one, but this also lets callers refuse streams written before
   * that authorship rule was enforced.
   */
  async uploaders(org: string, conversation: string): Promise<string[]> {
    return this.#db.within(org, async (db) => {
      const queried = (await db.execute(sql`
        select distinct uploaded_by
        from replay_frames
        where org_id = ${org} and conversation = ${conversation}
      `)) as unknown;
      const rows = (
        Array.isArray(queried) ? queried : ((queried as { rows?: unknown[] }).rows ?? [])
      ) as { uploaded_by?: unknown }[];
      return rows.map((row) => String(row.uploaded_by ?? ""));
    });
  }

  /** Notes in the audit chain that `label` opened a conversation's replay: watching is itself watched. */
  async recordView(
    org: string,
    label: string,
    conversation: string,
    owner: string,
    project: string,
    share?: string,
  ): Promise<void> {
    await this.#audit.record(org, label, {
      tool: "replay",
      target: conversation,
      decision: "viewed",
      detail: `replayed the conversation of ${owner}${project === "" ? "" : ` in ${project}`}${share === undefined ? "" : ` through share ${share}`}`,
    });
  }

  /** Notes an export before the file answers: taking the content out in bulk is more sensitive than watching it in place. */
  async recordExport(
    org: string,
    label: string,
    conversation: string,
    owner: string,
    project: string,
    format: "text" | "jsonl",
    frames: number,
  ): Promise<void> {
    await this.#audit.record(org, label, {
      tool: "replay",
      target: conversation,
      decision: "exported",
      detail: `exported ${frames} frames as ${format} from the conversation of ${owner}${project === "" ? "" : ` in ${project}`}`,
    });
  }

  /**
   * Opens a conversation's frames back into plaintext, in stream order — the
   * viewer's reader (slice 3) and the roundtrip proof of the tests. A frame
   * whose ciphertext does not open throws: repositioned or altered rows are
   * not replay.
   */
  read(org: string, conversation: string): Promise<ReplayFrame[]> {
    return this.#db.within(org, async (db) => {
      const [keyRow] = await db
        .select()
        .from(replayKeys)
        .where(and(eq(replayKeys.orgId, org), eq(replayKeys.conversation, conversation)));
      if (keyRow === undefined) return [];
      const dek = this.#kek.unwrap(keyRow.wrappedDek);
      const rows = await db
        .select()
        .from(replayFrames)
        .where(and(eq(replayFrames.orgId, org), eq(replayFrames.conversation, conversation)))
        .orderBy(replayFrames.seq);
      return rows.map((row) => {
        const sealed = Buffer.from(row.ciphertext, "base64");
        const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(row.nonce, "base64"));
        decipher.setAAD(aad(conversation, row.seq));
        decipher.setAuthTag(sealed.subarray(sealed.length - 16));
        const plaintext = Buffer.concat([
          decipher.update(sealed.subarray(0, sealed.length - 16)),
          decipher.final(),
        ]);
        const body = JSON.parse(plaintext.toString("utf8")) as unknown;
        const frame: ReplayFrame = { seq: row.seq, kind: row.kind, body };
        if (frameDigest(frame) !== row.digest) {
          throw new Error(
            `frame ${row.seq} of ${conversation} opens but does not match its digest`,
          );
        }
        return frame;
      });
    });
  }
}

/** What the viewer lists about one conversation: never the content. */
export interface ReplaySummary {
  conversation: string;
  project: string;
  owner: string;
  frames: number;
  firstReceivedAt: string;
  lastReceivedAt: string;
}
