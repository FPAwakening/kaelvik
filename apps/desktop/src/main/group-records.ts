import { createHash } from "node:crypto";
import { join } from "node:path";
import { app, safeStorage } from "electron";
import type { GroupAuditKind } from "../group-audit-types.js";
import type { Group } from "../groups.js";
import { GroupAuditStore } from "./group-audit.js";
import { interrupt } from "./group-domain.js";
import { sealingAvailable } from "./group-storage-guard.js";
import { t } from "./i18n.js";
import { sealDurable } from "./sealing.js";
import { inStore } from "./store-queue.js";

export class GroupRecords {
  readonly directory: string;
  private readonly auditStore: GroupAuditStore;
  private rows = new Map<string, Group>();
  private readonly failed = new Set<string>();
  private loading?: Promise<void>;
  private blocked = false;
  constructor(
    readonly scope: string,
    private readonly onUnavailable?: (id: string, last: Group | undefined) => void,
  ) {
    this.directory = join(
      app.getPath("userData"),
      "groups",
      createHash("sha256").update(scope).digest("hex"),
    );
    this.auditStore = new GroupAuditStore(this.directory, scope, {
      encrypt: (text) => safeStorage.encryptString(text),
      decrypt: (data) => safeStorage.decryptString(data),
      durable: sealDurable,
    });
  }
  private load() {
    if (this.blocked || !sealingAvailable()) throw new Error(t("meeting.storage"));
    this.loading ??= this.read().catch(() => {
      delete this.loading;
      this.blocked = true;
      throw new Error(t("meeting.storage"));
    });
    return this.loading;
  }
  private async read() {
    const rows = new Map<string, Group>();
    const restored = await this.auditStore.restore();
    for (const id of restored.failed) this.failed.add(id);
    for (const g of restored.groups) {
      try {
        if (
          g.messages.some((m) => ["queued", "running"].includes(m.state)) ||
          g.tasks.some((task) => task.status === "running")
        ) {
          // Neither queued automatic work nor an uncertain execution is replayed after restart.
          const next = structuredClone(g);
          interrupt(next);
          for (const task of next.tasks) if (task.status === "running") task.status = "unknown";
          next.paused = true;
          next.revision++;
          next.updated = Date.now();
          await this.auditStore.commit(g, next, "recovery");
          rows.set(next.id, next);
        } else {
          rows.set(g.id, g);
        }
      } catch {
        this.failed.add(g.id);
      }
    }
    this.rows = rows;
  }
  private fail(id: string): never {
    // The record may have been published before a snapshot rename failed. Until
    // restart, do not write or launch using that group's uncertain revision.
    const last = this.rows.get(id);
    this.failed.add(id);
    this.rows.delete(id);
    this.onUnavailable?.(id, last);
    throw new Error(t("meeting.storage"));
  }
  private check(id: string) {
    if (this.failed.has(id)) throw new Error(t("meeting.storage"));
  }
  async list() {
    await this.load();
    return [...this.rows.values()].sort((a, b) => b.updated - a.updated);
  }
  failedGroups() {
    return [...this.failed].sort().map((id) => ({ id }));
  }
  audit(id: string, before?: number, limit = 50) {
    return inStore(async () => {
      await this.load();
      this.check(id);
      const row = this.rows.get(id);
      if (!row) throw new Error(t("meeting.stale"));
      // Invalid pagination is not a storage failure and must not lock out the group.
      if (
        (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new Error(t("meeting.stale"));
      try {
        return await this.auditStore.page(row, before, limit);
      } catch {
        this.fail(id);
      }
    });
  }
  update(
    id: string,
    change: (value?: Group) => Group | undefined,
    kind: GroupAuditKind = "update",
    subject?: string,
    topicOverride?: string,
  ): Promise<Group | undefined> {
    return inStore(async () => {
      await this.load();
      this.check(id);
      const prev = this.rows.get(id);
      const next = change(prev ? structuredClone(prev) : undefined);
      if (!next) return prev;
      this.check(next.id);
      if (prev && next.id !== id) throw new Error(t("meeting.stale"));
      if (!prev && this.rows.has(next.id)) throw new Error(t("meeting.stale"));
      next.revision++;
      next.updated = Date.now();
      try {
        // Durability precedes changing the in-memory group or starting external actions.
        await this.auditStore.commit(prev, next, prev ? kind : "create", subject, topicOverride);
      } catch {
        this.fail(next.id);
      }
      this.rows.set(next.id, next);
      return next;
    });
  }
}
