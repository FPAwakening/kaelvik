import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, safeStorage } from "electron";
import { t } from "./i18n.js";
import type { RecordState } from "./meeting-domain.js";
import { sealDurable } from "./sealing.js";
import { inStore } from "./store-queue.js";

export class MeetingRecords {
  readonly directory: string;
  private readonly rows = new Map<string, RecordState>();
  private loading: Promise<void> | undefined;
  constructor(readonly scope: string) {
    this.directory = join(
      app.getPath("userData"),
      "meetings",
      createHash("sha256").update(scope).digest("hex"),
    );
  }
  private load(): Promise<void> {
    this.loading ??= this.read().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }
  private async read() {
    await mkdir(this.directory, { recursive: true });
    const files = await readdir(this.directory);
    for (const name of files) {
      if (!/^[a-f0-9-]{36}\.bin$/.test(name)) continue;
      try {
        const data = JSON.parse(
          safeStorage.decryptString(await readFile(join(this.directory, name))),
        );
        const m: RecordState = data.meeting;
        if (data.scope !== this.scope || name !== `${m.id}.bin`) throw new Error();
        if (m.status === "running") {
          m.status = m.phase === "recommend" ? "draft" : "paused";
          if (m.status === "draft") {
            m.phase = "idle";
            m.pending = [];
            delete m.direct;
          }
          m.error = t("meeting.restart");
          m.revision++;
        }
        for (const task of m.tasks) {
          if (task.status === "running") task.status = "unknown";
          if (task.status === "unknown" && !task.sessionId) {
            task.status = "failed";
            task.result = t("meeting.run.interrupted");
            m.revision++;
          }
        }
        this.rows.set(m.id, m);
      } catch {
        throw new Error(t("meeting.storage"));
      }
    }
  }
  /** Outside the write queue: a read never waits for the key to reach the disk (ADR 0136). */
  async list() {
    await this.load();
    return [...this.rows.values()].sort((a, b) => b.updated - a.updated);
  }
  update(id: string, change: (value?: RecordState) => RecordState | undefined) {
    return inStore(async () => {
      await this.load();
      const prev = this.rows.get(id);
      const m = change(prev ? structuredClone(prev) : undefined);
      if (!m) return prev;
      if (prev && m.id !== id) throw new Error(t("meeting.stale"));
      m.revision++;
      m.updated = Date.now();
      const file = join(this.directory, `${m.id}.bin`);
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await sealDurable();
        const data = safeStorage.encryptString(JSON.stringify({ scope: this.scope, meeting: m }));
        await writeFile(tmp, data, { flag: "wx", mode: 0o600, flush: true });
        await rename(tmp, file);
      } catch {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw new Error(t("meeting.storage"));
      }
      this.rows.set(m.id, m);
      return m;
    });
  }
  remove(id: string, revision: number) {
    return inStore(async () => {
      await this.load();
      const m = this.rows.get(id);
      if (
        !m ||
        m.revision !== revision ||
        m.status === "running" ||
        m.tasks.some((task) => ["running", "unknown", "review"].includes(task.status))
      )
        throw new Error(t("meeting.stale"));
      await rm(join(this.directory, `${m.id}.bin`));
      this.rows.delete(id);
      return m;
    });
  }
}
