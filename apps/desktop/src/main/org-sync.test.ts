import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => "C:/tmp/kaelvik-test" },
}));
vi.mock("./extras-ipc.js", () => ({
  market: { applyPolicy: () => Promise.resolve() },
}));
vi.mock("./paths.js", () => ({ auditLog: () => "C:/tmp/kaelvik-test/audit.log" }));

import type { PolicyInfo } from "../shared.js";
import { contexts, ctx, newContext } from "./context.js";
import { createOrgSync, type OrgSyncHost } from "./org-sync.js";

const builtin: PolicyInfo = {
  version: 0,
  signed: false,
  procedures: [],
  network: { mode: "allowlist", allow: [], state: "advisory" },
  gates: [],
  standards: "",
  repository: "",
  managed: false,
};

/** A core whose policy summary names its own repository and standards. */
function fakeCore(repository: string, standards: string) {
  const summary = {
    version: 3,
    signed: true,
    procedures: [],
    network: { mode: "allowlist" as const, allow: [], state: "enforced" as const },
    gates: [],
    standards,
    repository,
    recordSessions: repository === "org/alpha",
  };
  return {
    policy: () => Promise.resolve(summary),
    loadPolicy: () => Promise.resolve(),
  };
}

describe("syncPolicy across windows", () => {
  beforeEach(() => {
    contexts.splice(0, contexts.length, newContext());
  });

  it("writes each window's bucket from its own repository, never the first window's", async () => {
    const first = contexts[0] ?? newContext();
    const second = newContext();
    contexts.push(second);
    first.workspace = "C:/projects/alpha";
    second.workspace = "C:/projects/beta";
    first.gateway = fakeCore("org/alpha", "alpha rules") as never;
    second.gateway = fakeCore("org/beta", "beta rules") as never;

    // Buckets keyed exactly as index.ts keys them: the workspace of the scope
    // the write happens in — which is what this test puts under scrutiny.
    const buckets = new Map<string, PolicyInfo>();
    process.env.KAELVIK_POLICY_KEY = "ab".repeat(32);
    const host: OrgSyncHost = {
      account: { token: "tok" } as never,
      policySync: {
        configured: true,
        use: () => undefined,
        cached: () => Promise.resolve(undefined),
        fetch: () => Promise.resolve(undefined),
        remember: () => Promise.resolve(),
        forget: () => undefined,
      } as never,
      policy: () => buckets.get(ctx().workspace ?? "") ?? builtin,
      policyAt: (project) => buckets.get(project) ?? builtin,
      setPolicy: (next) => {
        buckets.set(ctx().workspace ?? "", next);
      },
      live: new Map(),
      projectCores: () => new Map(),
      applyFlow: () => Promise.resolve(),
      syncMcp: () => Promise.resolve(),
    };

    const sync = createOrgSync(host);
    await sync.syncPolicy("server");

    expect(buckets.get("C:/projects/alpha")?.standards).toBe("alpha rules");
    expect(buckets.get("C:/projects/alpha")?.repository).toBe("org/alpha");
    expect(buckets.get("C:/projects/beta")?.standards).toBe("beta rules");
    expect(buckets.get("C:/projects/beta")?.repository).toBe("org/beta");

    // Recording is each project's own decision: alpha records, beta does not.
    expect(buckets.get("C:/projects/alpha")?.recordSessions).toBe(true);
    expect(buckets.get("C:/projects/beta")?.recordSessions).not.toBe(true);
    delete process.env.KAELVIK_POLICY_KEY;
  });

  it("a run scoped to its project reads that project's bucket even after the window moved on", async () => {
    // The scope pinning itself is context.ts machinery: runForProject beats
    // the window's current workspace, so a background run never reads the
    // bucket of whatever project its home window switched to.
    const { runForProject, scopeProject } = await import("./context.js");
    const here = contexts[0] ?? newContext();
    here.workspace = "C:/projects/moved-to";
    const inside = runForProject("C:/projects/original", () => scopeProject());
    expect(inside).toBe("C:/projects/original");
    expect(scopeProject()).toBeUndefined();
  });
});
