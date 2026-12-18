import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { configFromEnv } from "./config.js";
import { Database } from "./database.js";
import { ProjectsService } from "./projects.service.js";
import { RunnerService } from "./runner.service.js";

it("recovers every organization, shares one runner slot fairly and discovers new schedules", {
  timeout: 90000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kaelvik-recovery-"));
  const config = configFromEnv({
    KAELVIK_SERVER_ADMIN_TOKEN: "admin-token-for-tests-0123456789",
    KAELVIK_SERVER_DATA: dataDir,
    KAELVIK_RUNNER_CONCURRENCY: "1",
  });
  const seed = await Database.open(config);
  const first = seed.defaultOrg;
  const second = await seed.createOrganization("zeta", "Zeta");
  const member = (db: Database, org: string) =>
    db.within(org, (d) =>
      d.execute(sql`
    insert into users (org_id, provider, external_id, login, name, role)
    values (${org}, 'test', 'boss', 'boss', 'Boss', 'admin')`),
    );
  for (const org of [first, second]) {
    await member(seed, org);
    const repo = org === first ? "alpha/repo" : "zeta/repo";
    await seed.within(org, async (d) => {
      await d.execute(sql`
        insert into runner_tasks (org_id, repo, creator_id, creator_login)
        select ${org}, ${repo}, id, login from users cross join generate_series(1,3)`);
      await d.execute(sql`
        insert into runner_tasks (org_id, repo, creator_id, creator_login, status, started_at, ticket_ref)
        select ${org}, ${repo}, id, login, 'running', now() - interval '2 hours', 'ERP-20' from users`);
      await d.execute(sql`
        insert into sessions (org_id, user_id, device_key, token_hash, expires_at)
        select ${org}, creator_id, 'runner-' || id::text, id::text, now() + interval '1 hour'
        from runner_tasks where status = 'running'`);
    });
  }
  await seed.close();
  const picked: string[] = [];
  const reported: string[] = [];
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = await createApp(config, {
    quiet: true,
    env: {},
    runner: {
      host: {
        cloneCredential: async (repo: string) => {
          picked.push(repo);
          throw new Error("offline");
        },
      } as never,
    },
    tickets: {
      list: async () => [],
      report: async (_key, text) => {
        reported.push(text);
      },
    },
  });
  try {
    const db = app.get(Database);
    const runner = app.get(RunnerService);
    await vi.waitFor(() => expect(picked).toHaveLength(6), { timeout: 5000 });
    expect(picked.slice(0, 2).sort()).toEqual(["alpha/repo", "zeta/repo"]);
    for (const org of [first, second]) {
      const tasks = await runner.list(org);
      expect(tasks).toHaveLength(4);
      expect(tasks.find((t) => t.ticketRef === "ERP-20")).toMatchObject({
        status: "failed",
        error: "control plane restarted",
      });
      expect(
        await db.within(org, (d) =>
          d.execute(sql`select id from sessions where revoked_at is null`),
        ),
      ).toMatchObject({ rows: [] });
    }
    const third = await db.createOrganization("later", "Later");
    await member(db, third);
    await app.get(ProjectsService).create(third, "later/repo", "Later");
    await db.within(third, (d) =>
      d.execute(sql`
      insert into runner_schedules (org_id, repo, creator_id, creator_login, prompt, cron, next_run_at)
      select ${third}, 'later/repo', id, login, 'check', '* * * * *', now() from users`),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(
      async () => {
        expect(await runner.list(third)).toMatchObject([{ repo: "later/repo", status: "failed" }]);
        expect(reported).toHaveLength(2);
      },
      { timeout: 5000 },
    );
    expect(reported.every((text) => text.includes("control plane restarted"))).toBe(true);
  } finally {
    await app.close();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 });
  }
});
