import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type GroupAuditEvent,
  type GroupAuditKind,
  type GroupAuditPage,
  groupAuditKinds,
} from "../group-audit-types.js";
import type { Group, GroupMessage, GroupTask } from "../groups.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const messageStates = ["queued", "running", "done", "failed", "interrupted"];
const taskStates = ["draft", "running", "review", "done", "failed", "unknown"];
const kinds = new Set<string>(groupAuditKinds);
const eventName = (sequence: number) => `${String(sequence).padStart(16, "0")}.bin`;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const stateDigest = (group: Group) => digest(JSON.stringify(group));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const validId = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);
const validNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validDigest = (value: unknown): value is string =>
  typeof value === "string" && digestPattern.test(value);

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid group audit");
}

interface Anchor {
  sequence: number;
  digest: string;
}
interface Snapshot {
  scope: string;
  group: Group;
  audit?: Anchor;
}
interface RecordEnvelope {
  scope: string;
  group: string;
  previous: string | null;
  state: string;
  event: GroupAuditEvent;
}
interface ChainRecord {
  envelope: RecordEnvelope;
  digest: string;
}

export interface GroupAuditCodec {
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
  durable(): Promise<void>;
}

async function optionalRead(file: string) {
  try {
    requireValid((await lstat(file)).isFile());
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// File writes use flush and atomic renames. On POSIX also sync the containing
// directory; Node cannot portably fsync an opened directory on Windows.
async function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function metadata(
  before: Group | undefined,
  after: Group,
  sequence: number,
  kind: GroupAuditKind,
  subject?: string,
  topicOverride?: string,
): GroupAuditEvent {
  requireValid(kinds.has(kind) && validId(after.topic));
  requireValid(subject === undefined || validId(subject));
  const topic =
    topicOverride ??
    (subject
      ? (after.tasks.find((entry) => entry.id === subject)?.topic ??
        after.messages.find((entry) => entry.id === subject)?.topic)
      : undefined) ??
    after.topic;
  requireValid(validId(topic) && after.topics.some((entry) => entry.id === topic));
  const messages: GroupAuditEvent["messages"] = [];
  const tasks: GroupAuditEvent["tasks"] = [];
  // A legacy snapshot establishes a starting point, not fictitious historical events.
  if (kind !== "migration") {
    const oldMessages = new Map(before?.messages.map((entry) => [entry.id, entry]));
    for (const entry of after.messages) {
      const old = oldMessages.get(entry.id);
      if (!validId(entry.id) || same(old, entry)) continue;
      requireValid(messageStates.includes(entry.state));
      messages.push({ id: entry.id, ...(old ? { from: old.state } : {}), to: entry.state });
    }
    const oldTasks = new Map(before?.tasks.map((entry) => [entry.id, entry]));
    for (const entry of after.tasks) {
      const old = oldTasks.get(entry.id);
      if (!validId(entry.id) || same(old, entry)) continue;
      requireValid(taskStates.includes(entry.status));
      tasks.push({
        id: entry.id,
        ...(old ? { from: old.status } : {}),
        to: entry.status,
        ...(typeof entry.accepted === "boolean" ? { accepted: entry.accepted } : {}),
      });
    }
  }
  return {
    sequence,
    revision: after.revision,
    at: Date.now(),
    kind,
    topic,
    ...(subject === undefined ? {} : { subject }),
    messages,
    tasks,
  };
}

// Rebuild rather than returning parsed objects. No unknown field from disk can
// become a public event, even if an otherwise well-formed record is corrupted.
function publicEvent(input: GroupAuditEvent): GroupAuditEvent {
  requireValid(
    input &&
      validNumber(input.sequence) &&
      input.sequence > 0 &&
      validNumber(input.revision) &&
      validNumber(input.at) &&
      kinds.has(input.kind) &&
      validId(input.topic) &&
      (input.subject === undefined || validId(input.subject)) &&
      Array.isArray(input.messages) &&
      Array.isArray(input.tasks),
  );
  return {
    sequence: input.sequence,
    revision: input.revision,
    at: input.at,
    kind: input.kind,
    topic: input.topic,
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    messages: input.messages.map((entry) => {
      requireValid(
        entry &&
          validId(entry.id) &&
          messageStates.includes(entry.to) &&
          (entry.from === undefined || messageStates.includes(entry.from)),
      );
      return {
        id: entry.id,
        ...(entry.from === undefined ? {} : { from: entry.from as GroupMessage["state"] }),
        to: entry.to,
      };
    }),
    tasks: input.tasks.map((entry) => {
      requireValid(
        entry &&
          validId(entry.id) &&
          taskStates.includes(entry.to) &&
          (entry.from === undefined || taskStates.includes(entry.from)) &&
          (entry.accepted === undefined || typeof entry.accepted === "boolean"),
      );
      return {
        id: entry.id,
        ...(entry.from === undefined ? {} : { from: entry.from as GroupTask["status"] }),
        to: entry.to,
        ...(entry.accepted === undefined ? {} : { accepted: entry.accepted }),
      };
    }),
  };
}

/**
 * The sealed snapshot anchors the committed record's ciphertext hash. Each
 * immutable numbered record links to its predecessor. A transaction stages its
 * sealed next snapshot, publishes the record, and only then renames the snapshot.
 * Restart may finish exactly one prepared publication, never replay a group action.
 *
 * This detects missing/reordered/modified records and torn publications against
 * the local snapshot. It cannot prevent a privileged attacker from rolling back
 * every file and its anchor together or deleting the entire profile.
 */
export class GroupAuditStore {
  private readonly chains = new Map<string, ChainRecord[]>();
  private readonly verificationCursors = new Map<string, number>();

  constructor(
    readonly directory: string,
    readonly scope: string,
    private readonly codec: GroupAuditCodec,
  ) {}

  private snapshotPath(id: string) {
    requireValid(validId(id));
    return join(this.directory, `${id}.bin`);
  }

  private pendingPath(id: string) {
    requireValid(validId(id));
    return join(this.directory, `${id}.pending`);
  }

  private auditPath(id: string) {
    requireValid(validId(id));
    return join(this.directory, `${id}.audit`);
  }

  private async names(id: string) {
    try {
      requireValid((await lstat(this.auditPath(id))).isDirectory());
      const names = await readdir(this.auditPath(id), { withFileTypes: true });
      const files = names.filter((entry) => !/^[0-9a-f-]{36}\.tmp$/.test(entry.name));
      requireValid(files.every((entry) => entry.isFile() && /^\d{16}\.bin$/.test(entry.name)));
      const sorted = files.map((entry) => entry.name).sort();
      requireValid(sorted.every((name, i) => name === eventName(i + 1)));
      return sorted;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private decodeSnapshot(raw: Buffer, id: string): Snapshot {
    const value = JSON.parse(this.codec.decrypt(raw)) as Snapshot;
    requireValid(
      value &&
        value.scope === this.scope &&
        value.group?.id === id &&
        validNumber(value.group.revision) &&
        validId(value.group.topic) &&
        Array.isArray(value.group.messages) &&
        Array.isArray(value.group.tasks) &&
        (value.audit === undefined ||
          (validNumber(value.audit.sequence) &&
            value.audit.sequence > 0 &&
            validDigest(value.audit.digest))),
    );
    return value;
  }

  private anchorMatches(snapshot: Snapshot, rows: ChainRecord[], count: number) {
    if (count === 0) return snapshot.audit === undefined;
    const last = rows[count - 1];
    return (
      last !== undefined &&
      snapshot.audit?.sequence === count &&
      snapshot.audit.digest === last.digest &&
      snapshot.group.revision === last.envelope.event.revision &&
      stateDigest(snapshot.group) === last.envelope.state
    );
  }

  private async readChain(id: string): Promise<ChainRecord[]> {
    const rows: ChainRecord[] = [];
    const files = await this.names(id);
    for (let offset = 0; offset < files.length; offset += 32) {
      const records = await Promise.all(
        files.slice(offset, offset + 32).map((name) => readFile(join(this.auditPath(id), name))),
      );
      for (const raw of records) {
        const envelope = JSON.parse(this.codec.decrypt(raw)) as RecordEnvelope;
        const event = publicEvent(envelope.event);
        const prev = rows.at(-1);
        requireValid(
          envelope.scope === digest(this.scope) &&
            envelope.group === id &&
            validDigest(envelope.state) &&
            event.sequence === rows.length + 1 &&
            envelope.previous === (prev?.digest ?? null) &&
            (prev
              ? event.revision === prev.envelope.event.revision + 1
              : event.kind === "migration" || (event.kind === "create" && event.revision === 1)),
        );
        rows.push({ envelope: { ...envelope, event }, digest: digest(raw) });
      }
    }
    return rows;
  }
  private async restoreGroup(id: string): Promise<Group | undefined> {
    const rows = await this.readChain(id);
    const raw = await optionalRead(this.snapshotPath(id));
    let snapshot = raw ? this.decodeSnapshot(raw, id) : undefined;
    const committed = snapshot?.audit?.sequence ?? 0;
    requireValid(
      (!snapshot || this.anchorMatches(snapshot, rows, committed)) &&
        committed <= rows.length &&
        rows.length - committed <= 1,
    );
    if (rows.length > committed) {
      // The published event is durable evidence of one pending snapshot. Never
      // accept an arbitrary staged file or recreate a missing event from it.
      const pending = await optionalRead(this.pendingPath(id));
      requireValid(pending);
      const prepared = this.decodeSnapshot(pending, id);
      requireValid(
        this.anchorMatches(prepared, rows, rows.length) &&
          (snapshot
            ? committed === 0
              ? rows[0]?.envelope.event.kind === "migration" &&
                stateDigest(prepared.group) === stateDigest(snapshot.group)
              : prepared.group.revision === snapshot.group.revision + 1
            : rows.length === 1 && rows[0]?.envelope.event.kind === "create"),
      );
      await rename(this.pendingPath(id), this.snapshotPath(id));
      await syncDirectory(this.directory);
      snapshot = prepared;
    } else {
      // Only an unpublished staging file is disposable. No canonical audit
      // record is ever truncated or removed by recovery.
      await rm(this.pendingPath(id), { force: true });
    }
    if (!snapshot) {
      requireValid(rows.length === 0);
      return;
    }
    this.chains.set(id, rows);
    if (!snapshot.audit) await this.commit(snapshot.group, snapshot.group, "migration");
    return snapshot.group;
  }

  async restore(): Promise<{ groups: Group[]; failed: string[] }> {
    await mkdir(this.directory, { recursive: true });
    const ids = new Set<string>();
    const failed = new Set<string>();
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      const match = /^([a-f0-9-]{36})\.(bin|pending|audit)$/.exec(entry.name);
      if (!match?.[1] || !validId(match[1])) continue;
      if (!(match[2] === "audit" ? entry.isDirectory() : entry.isFile())) failed.add(match[1]);
      ids.add(match[1]);
    }
    const groups: Group[] = [];
    for (const id of ids) {
      if (failed.has(id)) continue;
      try {
        const group = await this.restoreGroup(id);
        if (group) groups.push(group);
      } catch {
        // A damaged group is reported as unavailable. Never replace its
        // untrusted history, or hide independently valid groups in this scope.
        failed.add(id);
      }
    }
    return { groups, failed: [...failed] };
  }
  private async assertCurrent(
    previous: Group | undefined,
    id: string,
    range?: { start: number; end: number },
  ) {
    const rows = this.chains.get(id) ?? [];
    const raw = await optionalRead(this.snapshotPath(id));
    requireValid(previous ? raw !== undefined : raw === undefined);
    if (raw && previous) {
      const snapshot = this.decodeSnapshot(raw, id);
      requireValid(
        this.anchorMatches(snapshot, rows, rows.length) &&
          stateDigest(snapshot.group) === stateDigest(previous),
      );
    }
    // Check the complete numbered directory for missing/extra files on every
    // access. The head is always checked. Reopening verifies every ciphertext;
    // a history page verifies its returned range, and append checks a rotating
    // bounded batch of older ciphertexts. This avoids rereading O(n) bodies on
    // every chat transition. An altered older record outside that batch/page
    // is detected at its next verification, or at restart.
    const files = await this.names(id);
    requireValid(files.length === rows.length);
    const indices = new Set<number>();
    if (files.length) indices.add(files.length - 1);
    if (range) {
      for (let i = range.start; i < range.end; i++) indices.add(i);
    } else if (files.length) {
      const start = (this.verificationCursors.get(id) ?? 0) % files.length;
      const count = Math.min(32, files.length);
      for (let i = 0; i < count; i++) indices.add((start + i) % files.length);
      this.verificationCursors.set(id, (start + count) % files.length);
    }
    const positions = [...indices];
    for (let offset = 0; offset < positions.length; offset += 32) {
      await Promise.all(
        positions.slice(offset, offset + 32).map(async (index) => {
          const file = files[index];
          requireValid(file);
          const raw = await readFile(join(this.auditPath(id), file));
          requireValid(digest(raw) === rows[index]?.digest);
        }),
      );
    }
    return rows;
  }
  async commit(
    before: Group | undefined,
    after: Group,
    kind: GroupAuditKind,
    subject?: string,
    topicOverride?: string,
  ) {
    const id = after.id;
    requireValid(validId(id) && (!before || before.id === id));
    const rows = await this.assertCurrent(before, id);
    requireValid(
      kind === "migration"
        ? rows.length === 0 && before !== undefined && same(before, after)
        : before
          ? rows.length > 0 && after.revision === before.revision + 1
          : rows.length === 0 && kind === "create" && after.revision === 1,
    );
    const event = metadata(before, after, rows.length + 1, kind, subject, topicOverride);
    const envelope: RecordEnvelope = {
      scope: digest(this.scope),
      group: id,
      previous: rows.at(-1)?.digest ?? null,
      state: stateDigest(after),
      event,
    };
    await this.codec.durable();
    const encrypted = this.codec.encrypt(JSON.stringify(envelope));
    const hash = digest(encrypted);
    const snapshot = this.codec.encrypt(
      JSON.stringify({
        scope: this.scope,
        group: after,
        audit: { sequence: event.sequence, digest: hash },
      } satisfies Snapshot),
    );
    const directory = this.auditPath(id);
    await mkdir(directory, { recursive: true });
    await syncDirectory(this.directory);
    const pending = this.pendingPath(id);
    const tmp = join(directory, `${randomUUID()}.tmp`);
    // A failure leaves the prepared snapshot/evidence for recovery. It is unsafe
    // to reuse this instance as if the write necessarily failed before publication.
    await writeFile(pending, snapshot, { flag: "wx", mode: 0o600, flush: true });
    await syncDirectory(this.directory);
    await writeFile(tmp, encrypted, { flag: "wx", mode: 0o600, flush: true });
    await rename(tmp, join(directory, eventName(event.sequence)));
    await syncDirectory(directory);
    await rename(pending, this.snapshotPath(id));
    await syncDirectory(this.directory);
    rows.push({ envelope, digest: hash });
    this.chains.set(id, rows);
  }

  async page(group: Group, before?: number, limit = 50): Promise<GroupAuditPage> {
    requireValid(
      (before === undefined || (validNumber(before) && before > 0)) &&
        Number.isSafeInteger(limit) &&
        limit >= 1 &&
        limit <= 100,
    );
    const count = this.chains.get(group.id)?.length ?? 0;
    const end = Math.min(count, before === undefined ? count : before - 1);
    const start = Math.max(0, end - limit);
    const rows = await this.assertCurrent(group, group.id, { start, end });
    const events = rows
      .slice(start, end)
      .reverse()
      .map((row) => publicEvent(row.envelope.event));
    return { events, ...(start > 0 ? { nextBefore: start + 1 } : {}) };
  }
}
