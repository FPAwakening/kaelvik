import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();

const ADMIN = "e2e-admin-token-0123456789abcdef";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * The real control plane — the same `createApp` production runs, with its own
 * database, signing key, gateway relay and audit chain. The one test seam is
 * the identity provider: this one approves every device sign-in as `dev`,
 * where the real one would send the person to the code host's sign-in page.
 */
async function startControlPlane(modelUrl) {
  const { createApp } = await import("../../../apps/server/dist/app.js");
  const provider = {
    name: "github",
    async start() {
      return {
        deviceCode: "e2e-device",
        userCode: "E2E-CODE",
        verificationUri: "http://127.0.0.1/device",
        interval: 0,
        expiresIn: 900,
      };
    },
    async poll() {
      return { status: "ok", identity: { externalId: "dev-1", login: "dev", name: "Dev" } };
    },
  };
  const app = await createApp(
    {
      host: "127.0.0.1",
      port: 0,
      databaseUrl: undefined,
      dataDir: mkdtempSync(join(tmpdir(), "kaelvik-org-e2e-")),
      adminToken: ADMIN,
      github: undefined,
      githubApp: undefined,
      oidc: undefined,
      authProvider: undefined,
      admins: [],
      members: ["dev"],
      sessionDays: 30,
      auditRetentionDays: 0,
      replayRetentionDays: 0,
      adminDir: undefined,
      model: {
        baseUrl: modelUrl,
        name: "scripted",
        apiKey: "e2e-key",
        contextTokens: 128000,
        dailyTokens: 0,
        internal: true,
      },
      bundleValidityDays: 7,
      runner: { concurrency: 1, timeoutMinutes: 30 },
    },
    { quiet: true, provider },
  );
  await app.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  return {
    url,
    /** An administrator's call, signed with the emergency token. */
    async api(path, init = {}) {
      const response = await fetch(`${url}${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${ADMIN}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (!response.ok) {
        throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
      }
      return response.json();
    },
    close: () => app.close(),
  };
}

/** A throwaway CDP connection to one of the app's windows, for multi-window assertions. */
async function connectPage(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve) => {
    socket.onopen = resolve;
  });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      next += 1;
      waiting.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  return {
    async ev(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      return result.result?.result?.value;
    },
    close: () => socket.close(),
  };
}

const appPages = async (port) =>
  (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(
    (page) => page.type === "page",
  );

describe("desktop and control plane, end to end", () => {
  let box;
  let model;
  let control;
  let app;
  before(async () => {
    box = sandbox({ "app.txt": "v1\n" });
    git(box.workspace, "init", "-q", "-b", "main");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
    // Only a remote on a host names a repository; the core never pushes here.
    git(box.workspace, "remote", "add", "origin", "https://code.example.test/acme/shop.git");

    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") {
        if (last.text.includes("api.internal.acme")) {
          return { text: "内部接口的地址是 api.internal.acme。" };
        }
        return { text: `结果：${last.text.slice(0, 200)}` };
      }
      if (last.text.includes("内部接口")) {
        return { calls: [{ name: "kb_search", arguments: { query: "internal api base" } }] };
      }
      return { text: "好的。" };
    });
    control = await startControlPlane(model.url);
    // Administrator work first: a signed policy and a shared knowledge entry.
    await control.api("/v1/admin/policy", {
      method: "POST",
      body: {
        procedures: [
          {
            id: "fix",
            title: "修复缺陷",
            steps: [
              { title: "定位", prompt: "找到问题并说明", tools: ["file_read", "file_search"] },
            ],
          },
        ],
        standards: "every change ships with a test",
      },
    });
    await control.api("/v1/admin/knowledge", {
      method: "POST",
      body: {
        title: "Internal API",
        body: "The internal API base is https://api.internal.acme/v2.",
        departments: [],
      },
    });
    const { publicKey } = await (await fetch(`${control.url}/v1/policy/key`)).json();
    app = await launch(box, model, {
      KAELVIK_SERVER_URL: control.url,
      KAELVIK_POLICY_KEY: publicKey,
      // This desktop has no model of its own: every request must take the gateway.
      KAELVIK_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
      KAELVIK_MODEL_API_KEY: "",
    });
    await app.resize(1280, 860);
  });
  after(async () => {
    await app?.close();
    await control?.close();
    await model?.close();
    box?.dispose();
  });

  it("signs in through the device flow and the server knows the member", async () => {
    await app.ev("window.kaelvik.signIn()");
    await app.until(`window.kaelvik.auth().then((state) => state.user?.login === "dev")`, 30000);
    const members = await control.api("/v1/admin/members");
    const dev =
      members.find?.((member) => member.login === "dev") ??
      members.members?.find((member) => member.login === "dev");
    assert.ok(dev !== undefined, "the control plane knows the member who signed in");
  });

  it("picks up the signed policy bundle issued for this repository", async () => {
    await app.until(
      `window.kaelvik.policy().then((p) => p.signed === true && p.version === 1 && p.managed === true)`,
      30000,
    );
    const policy = await app.ev("window.kaelvik.policy()");
    assert.equal(policy.standards, "every change ships with a test");
    assert.ok(
      policy.procedures.some((procedure) => procedure.id === "fix"),
      "the bundle carries the published procedure",
    );
    assert.equal(policy.repository, "acme/shop");
    // The bundle survives the server being unreachable: it is kept on disk.
    assert.ok(
      existsSync(join(box.data, "policy.acme_shop.json")),
      "the accepted bundle is cached under the data directory",
    );
  });

  it("relays chat through the organization's gateway, not a key of its own", async () => {
    await app.say("随便聊聊");
    await app.until(
      `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("好的。"))`,
    );
    assert.ok(model.requests.length > 0, "the gateway relayed the request to the model");
    // The server books relayed use against the member: the console can see it.
    let usage = [];
    for (let waited = 0; waited < 10000; waited += 400) {
      usage = await control.api("/v1/admin/usage/models");
      if (usage.some((row) => row.requests > 0)) break;
      await sleep(400);
    }
    assert.ok(
      usage.some((row) => row.requests > 0),
      "the control plane recorded the relayed usage",
    );
  });

  it("answers kb_search from the organization's knowledge base", async () => {
    await app.say("查一下内部接口的地址");
    await app.until(
      `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("api.internal.acme"))`,
    );
  });

  it("reports the run into the organization's audit chain", async () => {
    // uploadAudit flushes after each send; give the upload a moment to land.
    let events = [];
    for (let waited = 0; waited < 20000; waited += 500) {
      const page = await control.api("/v1/admin/audit/events?actor=dev&limit=50");
      events = page.events ?? [];
      if (events.length > 0) break;
      await sleep(500);
    }
    assert.ok(events.length > 0, "the member's audit events reached the control plane");
    const verified = await control.api("/v1/admin/audit/verify");
    assert.equal(verified.ok, true, "the audit chain is intact");
    assert.deepEqual(app.errors, []);
  });

  it("scopes each window's policy to its own project (ADR 0134)", async () => {
    // A second repository the organization pins a project standards layer for.
    const erp = mkdtempSync(join(tmpdir(), "kaelvik-org-erp-"));
    git(erp, "init", "-q", "-b", "main");
    git(erp, "config", "core.autocrlf", "false");
    writeFileSync(join(erp, "erp.txt"), "erp\n");
    git(erp, "add", "-A");
    git(erp, "commit", "-qm", "start");
    git(erp, "remote", "add", "origin", "https://code.example.test/acme/erp.git");
    // Version 2 keeps the organization layer as it was and adds a project layer
    // for acme/erp only: both windows end up on the same version, so the two
    // standards texts can only differ if each window reads its own bucket.
    await control.api("/v1/admin/policy", {
      method: "POST",
      body: {
        procedures: [],
        standards: "every change ships with a test",
        projects: { "acme/erp": { standards: "erp projects ship with docs" } },
      },
    });
    // Opening the project in a second window triggers a sync that walks every
    // window in its own scope: the shop window is refreshed to v2 without the
    // project layer, the erp window to v2 with it.
    await app.ev(`window.kaelvik.spawnProject(${JSON.stringify(erp)})`);
    for (let n = 0; n < 50 && (await appPages(app.port)).length < 2; n += 1) await sleep(200);
    const pages = await appPages(app.port);
    assert.equal(pages.length, 2, "the second project opened in its own window");
    const reads = [];
    for (const page of pages) {
      const conn = await connectPage(page.webSocketDebuggerUrl);
      let policy;
      for (let n = 0; n < 100; n += 1) {
        policy = await conn.ev("window.kaelvik.policy()");
        if (policy?.version === 2) break;
        await sleep(300);
      }
      reads.push({ policy, close: () => conn.close() });
    }
    try {
      for (const { policy } of reads) {
        assert.equal(policy?.version, 2, "every window picked up the new version");
      }
      const withLayer = reads.filter(({ policy }) =>
        (policy.standards ?? "").includes("erp projects ship with docs"),
      );
      const withoutLayer = reads.filter(
        ({ policy }) => !(policy.standards ?? "").includes("erp projects ship with docs"),
      );
      assert.equal(withLayer.length, 1, "exactly one window carries the erp project's layer");
      assert.equal(withoutLayer.length, 1, "the shop window keeps the organization layer only");
      assert.ok(
        (withoutLayer[0].policy.standards ?? "").includes("every change ships with a test"),
        "the organization layer still composes everywhere",
      );
    } finally {
      for (const read of reads) read.close();
    }
    assert.deepEqual(app.errors, []);
  });
});
