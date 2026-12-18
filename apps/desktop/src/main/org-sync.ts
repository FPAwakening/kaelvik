import { createHash } from "node:crypto";
import { join } from "node:path";
import { type CoreGateway, ReplayUploader, ReplayUploadRefused } from "@kaelvik/agent-runtime";
import type { ReplayUpload } from "@kaelvik/protocol";
import { app } from "electron";
import type { PolicyInfo } from "../shared.js";
import type { Account } from "./account.js";
import { AuditUploader, Refused } from "./audit-upload.js";
import { type Conversation, contexts, ctx, emit, runIn } from "./context.js";
import { market } from "./extras-ipc.js";
import { auditLog } from "./paths.js";
import { type PolicySync, SignedOut } from "./policy-sync.js";

/** What keeping in step with the control plane needs from the host; state that changes is read at call time. */
export interface OrgSyncHost {
  account: Account;
  policySync: PolicySync;
  policy: () => PolicyInfo;
  /** The policy of one project by its path, for process-wide loops that have no window scope of their own. */
  policyAt: (project: string) => PolicyInfo;
  setPolicy: (policy: PolicyInfo) => void;
  live: Map<string, Conversation>;
  projectCores: () => Map<string, { core: CoreGateway; ready: Promise<void> }>;
  applyFlow: (c: Conversation) => Promise<void>;
  syncMcp: () => Promise<void>;
}

/** What goes to and comes from the control plane on a timer: the audit log, session replay, and the policy in force. */
export function createOrgSync(host: OrgSyncHost) {
  const { account, policySync } = host;

  /** Sends the audit log to the control plane while someone is signed in. */
  const auditUploader = new AuditUploader(
    auditLog(),
    join(app.getPath("userData"), "audit-upload.json"),
    async (upload) => {
      const response = await fetch(
        `${(process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "")}/v1/audit/events`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
          body: JSON.stringify(upload),
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (response.status === 401) {
        await account.forget();
        throw new Error("signed out");
      }
      // 400 means these records will never be accepted; anything else is worth another try later.
      if (response.status === 400) throw new Refused(await response.text());
      if (!response.ok) throw new Error(`control plane answered ${response.status}`);
    },
    // What happened on this machine before it joined the organization is not sent.
    { history: false },
  );

  /** Uploads what the audit log has gained. Failures are left for the next attempt; nothing is lost meanwhile. */
  function uploadAudit(): void {
    if (!policySync.configured || account.token === undefined) return;
    auditUploader.flush().catch((error: unknown) => {
      console.error(
        "Uploading the audit log failed:",
        error instanceof Error ? error.message : error,
      );
    });
  }

  /**
   * Sends the verified replay stream of every known core's conversations to the
   * control plane — only while the organization's signed policy asks for it
   * (ADR 0027); the default and the unsigned state keep everything local.
   * One uploader per core, because each core holds a store of its own.
   */
  const replayUploaders = new Map<string, ReplayUploader>();

  async function replaySend(upload: ReplayUpload): Promise<void> {
    const response = await fetch(
      `${(process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "")}/v1/replay/frames`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
        body: JSON.stringify(upload),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (response.status === 401) {
      await account.forget();
      throw new Error("signed out");
    }
    // 400 means these frames will never be accepted; anything else is worth another try later.
    if (response.status === 400) throw new ReplayUploadRefused(await response.text());
    if (!response.ok) throw new Error(`control plane answered ${response.status}`);
  }

  function uploadReplay(): void {
    if (account.token === undefined) return;
    // Recording is each project's own decision (ADR 0027): the bundle signed
    // for one repository cannot switch another project's sessions on or off.
    const targets: [string, string, () => CoreGateway | undefined][] = [
      ["gateway", ctx().workspace ?? "", () => ctx().gateway],
    ];
    for (const [path, entry] of host.projectCores()) {
      targets.push([
        createHash("sha1").update(path).digest("hex").slice(0, 16),
        path,
        () => entry.core,
      ]);
    }
    for (const [key, project, core] of targets) {
      if (host.policyAt(project).recordSessions !== true) continue;
      let uploader = replayUploaders.get(key);
      if (uploader === undefined) {
        uploader = new ReplayUploader(
          core,
          join(app.getPath("userData"), `replay-upload-${key}.json`),
          replaySend,
        );
        replayUploaders.set(key, uploader);
      }
      uploader.flush().catch((error: unknown) => {
        console.error(
          "Uploading session replay failed:",
          error instanceof Error ? error.message : error,
        );
      });
    }
  }

  /**
   * Brings the policy in force up to date: from the copy kept on disk when the
   * core has just started, from the control plane otherwise. A bundle the core
   * refuses changes nothing. Skipped while the agent is working or inside a
   * procedure, so the rules never change under a step in progress.
   */
  async function syncPolicy(from: "cache" | "server"): Promise<void> {
    // Every window answers for its own project: a bundle is signed for one
    // repository, so fetching it through the first window's core and spreading
    // the summary over every window — what this once did — dressed each
    // project in the first project's rules.
    for (const here of contexts) {
      if (here.gateway === undefined) continue;
      await runIn(here, () => syncOne(from, here)).catch(() => undefined);
    }
  }

  async function syncOne(from: "cache" | "server", here: (typeof contexts)[number]): Promise<void> {
    const core = here.gateway;
    if (core === undefined) return;
    let error: string | undefined;
    let bundle: Parameters<CoreGateway["loadPolicy"]>[0] | undefined;
    try {
      // The core read which repository this workspace is when it started; bundles are fetched for that one.
      policySync.use((await core.policy()).repository);
      if (!process.env.KAELVIK_POLICY_KEY) {
        // Without the organization's key no bundle can be checked, so none is fetched and the built-in policy stays.
      } else if (from === "cache") {
        const cached = await policySync.cached();
        if (cached !== undefined) {
          await core.loadPolicy(cached).catch((refused: unknown) => {
            policySync.forget();
            throw refused;
          });
          bundle = cached;
        }
      } else {
        const fresh = await policySync.fetch();
        if (fresh !== undefined) {
          await core.loadPolicy(fresh);
          await policySync.remember(fresh);
          bundle = fresh;
        }
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      // The server refused the session: it was revoked or the account disabled.
      if (caught instanceof SignedOut && account.token !== undefined) {
        await account.forget();
      }
    }
    if (core !== here.gateway) return;
    // Each conversation of this project takes the new rules when it is neither
    // working nor inside a procedure, so they never change under a step in
    // progress. Conversations of another window's project are not touched:
    // their bundle arrives when their own window syncs.
    for (const c of host.live.values()) {
      if (c.project !== here.workspace || c.running !== undefined || c.flow.mode === "sop")
        continue;
      if (bundle !== undefined) await c.core.loadPolicy(bundle).catch(() => undefined);
      // Accepting a bundle resets the core's mode; put it back.
      await host.applyFlow(c).catch(() => undefined);
    }
    const summary = await core.policy();
    const { dlp, ...rest } = summary;
    const policy: PolicyInfo = {
      ...rest,
      ...(dlp === undefined ? {} : { dlp }),
      managed: policySync.configured && Boolean(process.env.KAELVIK_POLICY_KEY),
      ...(error === undefined ? {} : { error }),
    };
    host.setPolicy(policy);
    await market.applyPolicy(policy).catch(() => undefined);
    void host.syncMcp();
    emit({ type: "policy", policy });
  }

  return { uploadAudit, uploadReplay, syncPolicy };
}
