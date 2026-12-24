import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HoronSyncReply } from "../horon-sync.js";
import type { PolicyInfo } from "../shared.js";
import type { Conversation, WindowContext } from "./context.js";
import {
  disconnectHoronScope,
  enforceHoronRules,
  hasHoronGuard,
  registerHoronSync,
} from "./horon-sync-host.js";
import type { Market } from "./market.js";

const host = vi.hoisted(() => ({
  here: undefined as unknown as WindowContext,
  calls: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  picked: vi.fn(),
}));
vi.mock("electron", () => ({ dialog: { showOpenDialog: host.picked } }));
vi.mock("./context.js", () => ({
  ctx: () => host.here,
  handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => host.calls.set(name, fn),
  ownerOf: () => host.here,
  runIn: (_here: unknown, work: () => unknown) => work(),
  runForProject: (_project: unknown, work: () => unknown) => work(),
}));
vi.mock("./i18n.js", () => ({ t: (key: string) => key }));

const output = (text: string) =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
  });
const rule = (active: boolean) => {
  const rules = {
    aliases: [],
    compose_members: [[2, 1, 1]],
    concepts: [
      [1, "fixture", "sensor", active ? 1 : 0, "permanent", null, null],
      [2, "guard", "guard", 0, null, "AND", null],
    ],
    inhibitions: [],
    sensor_hooks: [],
    tool_guards: [[1, 2, "file_write", null, "2026-01-01", null]],
  };
  return JSON.stringify({
    version: createHash("sha256").update(JSON.stringify(rules)).digest("hex"),
    rules,
  });
};
describe("Horon selected-file grants", () => {
  let root: string, temp: string, file: string, c: Conversation, policy: PolicyInfo;
  let allowed: boolean, installed: boolean;
  const report = vi.fn().mockResolvedValue(undefined);
  const action = async (name: string, token?: string) =>
    (await host.calls.get("horon:sync")?.(host.here.active?.id, name, token)) as HoronSyncReply;
  beforeEach(async () => {
    temp = await realpath(tmpdir());
    root = await mkdtemp(join(temp, "horon-sync-"));
    file = join(root, "export.json");
    allowed = true;
    installed = true;
    policy = {
      version: 0,
      signed: false,
      managed: false,
      procedures: [],
      network: { mode: "allowlist", allow: [], state: "advisory" },
      gates: [],
      standards: "",
      repository: "",
    };
    const core = {
      pathsMayRead: async (paths: string[]) => Object.fromEntries(paths.map((p) => [p, allowed])),
      readIndexFile: async () => ({
        text: await readFile(file, "utf8"),
        size: (await stat(file)).size,
        mtimeMs: (await stat(file)).mtimeMs,
      }),
    };
    host.here = {
      opening: 0,
      workspace: root,
      window: { isDestroyed: () => false },
    } as unknown as WindowContext;
    c = {
      id: "fixture",
      core,
      boot: Promise.resolve(),
      home: host.here,
      root,
      project: root,
    } as unknown as Conversation;
    host.here.active = c;
    host.picked.mockReset().mockResolvedValue({ canceled: false, filePaths: [file] });
    report.mockClear();
    registerHoronSync(
      {
        activeHoron: async () =>
          installed ? { digest: "fixture-signature", version: "1.0.0" } : undefined,
        reportHoron: report,
      } as unknown as Market,
      () => policy,
    );
  });
  afterEach(async () => {
    disconnectHoronScope(c);
    if (host.here.active) disconnectHoronScope(host.here.active);
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^horon-sync-/);
    await rm(root, { recursive: true, force: true });
  });
  it("does not authorize a changed source, returns irreversible masks, and clears cache on read denial", async () => {
    await writeFile(file, output("initial"));
    const preview = (await action("pick")).state;
    if (preview.status !== "preview") throw Error(JSON.stringify(preview));
    await writeFile(file, output("changed"));
    expect((await action("authorize", preview.token)).state.status).toBe("stale");
    await writeFile(file, output('Share this summary. password = "FixtureSecret!42"'));
    const next = (await action("pick")).state;
    if (next.status !== "preview") throw Error(JSON.stringify(next));
    expect(JSON.stringify(next)).not.toContain("FixtureSecret!42");
    const active = (await action("authorize", next.token)).state;
    expect(active.status).toBe("active");
    allowed = false;
    const refreshed = await action("refresh");
    expect(refreshed.state.status).toBe("invalid");
    expect(JSON.stringify(refreshed)).not.toContain("Share this summary");
  });
  it("retains stale deny scope on changed file, signature loss or reopening the same session object", async () => {
    await writeFile(file, rule(false));
    const preview = (await action("pick")).state;
    if (preview.status !== "preview") throw Error(JSON.stringify(preview));
    expect(preview.data.kind).toBe("rules");
    expect((await action("authorize", preview.token)).state.status).toBe("active");
    expect(await enforceHoronRules(c, { name: "file_write" }, () => policy)).toBe(
      "horon.sync.guardDenied",
    );
    expect(await enforceHoronRules(c, { name: "file_read" }, () => policy)).toBeUndefined();
    await writeFile(file, rule(true));
    expect(await enforceHoronRules(c, { name: "file_write" }, () => policy)).toBe(
      "horon.sync.guardStale",
    );
    const reopened = { ...c, root, project: root };
    host.here.active = reopened;
    host.here.opening++;
    installed = false;
    expect(hasHoronGuard(reopened)).toBe(true);
    expect(await enforceHoronRules(reopened, { name: "file_write" }, () => policy)).toBe(
      "horon.sync.guardStale",
    );
    expect(hasHoronGuard({ ...c, id: "another" })).toBe(false);
    expect((await action("state")).state.status).toBe("stale");
    await action("disconnect");
    expect(hasHoronGuard(reopened)).toBe(false);
    expect(await enforceHoronRules(reopened, { name: "file_write" }, () => policy)).toBeUndefined();
    expect(JSON.stringify(report.mock.calls)).not.toContain("FixtureSecret");
  });
  it("does not lose the approved refusal boundary when a previously canonical project root becomes a link", async () => {
    await writeFile(file, rule(false));
    const preview = (await action("pick")).state;
    if (preview.status !== "preview") throw Error(JSON.stringify(preview));
    expect((await action("authorize", preview.token)).state.status).toBe("active");
    const moved = `${root}-moved`;
    expect(dirname(moved)).toBe(temp);
    await rename(root, moved);
    let linked = false;
    try {
      await symlink(moved, root, process.platform === "win32" ? "junction" : "dir");
      linked = true;
      expect(hasHoronGuard(c)).toBe(true);
      expect(await enforceHoronRules(c, { name: "file_write" }, () => policy)).toBe(
        "horon.sync.guardStale",
      );
      expect((await action("state")).state.status).toBe("stale");
    } finally {
      if (linked) await unlink(root);
      await rename(moved, root);
    }
  });
});
