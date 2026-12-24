import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  evaluateHoronRules,
  horonSyncReference,
  readHoronRules,
  readHoronSync,
} from "@kaelvik/agent-runtime";
import { canonicalJson } from "@kaelvik/extensions";
import { redactOutbound } from "@kaelvik/protocol";
import { dialog } from "electron";
import type { HoronSyncData, HoronSyncReply, HoronSyncView } from "../horon-sync.js";
import type { PolicyInfo } from "../shared.js";
import {
  type Conversation,
  ctx,
  handle,
  ownerOf,
  runForProject,
  runIn,
  type WindowContext,
} from "./context.js";
import { t } from "./i18n.js";
import type { Market } from "./market.js";

const BYTE_LIMIT = 64 * 1024;
const POLL = 3_000;
const PREVIEW_TTL = 5 * 60_000;
const GRANT_TTL = 60 * 60_000;
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
type Event = "Context" | "Rules";
type SyncDecision = "syncAuthorized" | "syncUpdated" | "syncStopped" | "syncDenied" | "syncRefused";
type ReadResult = { digest: string; data: HoronSyncData };
type Lease = {
  here: WindowContext;
  c: Conversation;
  opening: number;
  root: string;
  project: string;
  source: string;
  file: string;
  marketDigest: string;
  policyDigest: string;
  version: string;
  mode: "preview" | "active";
  expires: number;
  token: string;
  value?: ReadResult;
  updatedAt: number;
  event: Event;
  timer: ReturnType<typeof setTimeout> | undefined;
  reading: Promise<void> | undefined;
  allowed: () => Promise<boolean>;
  record: (decision: SyncDecision, actor?: Conversation) => Promise<void>;
};
const leases = new WeakMap<WindowContext, Lease>();
const MAX_GUARDS = 64;
const guardKey = (c: Conversation) => {
  const project = resolve(c.project);
  return JSON.stringify([process.platform === "win32" ? project.toLowerCase() : project, c.id]);
};
const guards = new Map<
  string,
  {
    lease: Lease;
    tools: Set<string>;
    snapshot: Extract<HoronSyncData, { kind: "rules" }>["snapshot"];
    stale: boolean;
  }
>();
const same = (a: string, b: string) => relative(a, b) === "";
const inside = (root: string, file: string) => {
  const path = relative(root, file);
  return !!path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
};
const sameFile = (a: Stats, b: Stats) =>
  a.isFile() &&
  b.isFile() &&
  a.nlink === 1 &&
  b.nlink === 1 &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;
const current = (lease: Lease) =>
  leases.get(lease.here) === lease &&
  lease.here.window !== undefined &&
  !lease.here.window.isDestroyed() &&
  lease.here.active === lease.c &&
  lease.here.opening === lease.opening &&
  lease.here.workspace === lease.project &&
  lease.c.root === lease.root &&
  !lease.c.rewinding &&
  Date.now() < lease.expires;

function forget(lease: Lease) {
  if (lease.timer) clearTimeout(lease.timer);
  delete lease.value;
  if (leases.get(lease.here) === lease) leases.delete(lease.here);
  const guard = guards.get(guardKey(lease.c));
  if (guard?.lease === lease) guard.stale = true;
}

/** Explicit member action, never called as a consequence of a failed read or signature. */
export function disconnectHoronScope(c: Conversation) {
  const guard = guards.get(guardKey(c));
  const lease = leases.get(ownerOf(c) ?? c.home);
  if (lease?.c === c) forget(lease);
  if (guard) forget(guard.lease);
  guards.delete(guardKey(c));
}
export function hasHoronGuard(c: Conversation) {
  return guards.has(guardKey(c));
}

async function read(lease: Lease, policy: PolicyInfo): Promise<ReadResult | undefined> {
  try {
    if (!current(lease) || !(await lease.allowed())) return;
    const actual = await realpath(lease.file);
    const info = await lstat(lease.file);
    if (
      !inside(lease.root, actual) ||
      !same(actual, lease.file) ||
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > BYTE_LIMIT
    )
      return;
    if ((await lease.c.core.pathsMayRead([lease.source]))[lease.source] !== true || !current(lease))
      return;
    const result = await lease.c.core.readIndexFile(lease.source, undefined, BYTE_LIMIT);
    if (
      !result ||
      result.unchanged ||
      !current(lease) ||
      !same(await realpath(lease.file), lease.file) ||
      (await lease.c.core.pathsMayRead([lease.source]))[lease.source] !== true ||
      !(await lease.allowed())
    )
      return;
    const raw = result.text;
    const bytes = Buffer.from(raw, "utf8");
    if (
      bytes.length > BYTE_LIMIT ||
      result.size !== info.size ||
      bytes.length !== info.size ||
      !sameFile(info, await lstat(lease.file))
    )
      return;
    // The core may decode other text encodings. Use a bounded, identity-checked
    // descriptor to verify the exact selected UTF-8 bytes against its result.
    const handle = await open(lease.file, "r");
    try {
      if (!sameFile(info, await handle.stat())) return;
      const buffer = Buffer.alloc(info.size + 1);
      let readBytes = 0;
      while (readBytes < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          readBytes,
          buffer.length - readBytes,
          readBytes,
        );
        if (!bytesRead) break;
        readBytes += bytesRead;
      }
      if (
        readBytes !== bytes.length ||
        !buffer.subarray(0, readBytes).equals(bytes) ||
        !sameFile(info, await handle.stat()) ||
        !sameFile(info, await lstat(lease.file)) ||
        !(await lease.allowed())
      )
        return;
    } finally {
      await handle.close();
    }
    const digest = hash(raw);
    const rules = readHoronRules(raw);
    if (rules) return { digest, data: { kind: "rules", snapshot: rules } };
    const output = readHoronSync(raw);
    if (!output) return;
    // Cache irreversible redactions rather than the raw export or reversible secret mappings.
    const mask = (value: string) =>
      redactOutbound(value, policy.dlp?.rules?.domains ?? [], {
        scope: "full",
        rules: { custom: policy.dlp?.rules?.custom ?? [] },
      }).text;
    const masked = mask(output.text);
    const name = output.kind === "memory" ? { name: mask(output.name) } : {};
    return { digest, data: { kind: "output", output: { ...output, ...name, text: masked } } };
  } catch {
    return;
  }
}

/** A rule grant only adds a refusal. A failed or changed read never drops an existing refusal boundary. */
export async function enforceHoronRules(
  c: Conversation,
  call: { name: string },
  policyNow: () => PolicyInfo,
): Promise<string | undefined> {
  const guard = guards.get(guardKey(c));
  if (!guard?.tools.has(call.name)) return;
  if (guard.lease.c !== c) {
    guard.stale = true;
    forget(guard.lease);
  }
  if (!guard.stale) {
    const value = await runIn(guard.lease.here, () =>
      runForProject(c.project, () => read(guard.lease, policyNow())),
    ).catch(() => undefined);
    if (!value || value.digest !== guard.lease.value?.digest || value.data.kind !== "rules") {
      guard.stale = true;
      forget(guard.lease);
    }
  }
  if (guards.get(guardKey(c)) !== guard) {
    return guards.has(guardKey(c)) ? t("horon.sync.guardStale") : undefined;
  }
  if (guard.stale || evaluateHoronRules(guard.snapshot, call)) {
    await guard.lease.record("syncDenied", c);
    return t(guard.stale ? "horon.sync.guardStale" : "horon.sync.guardDenied");
  }
  return undefined;
}

export function registerHoronSync(market: Market, policyNow: () => PolicyInfo | undefined) {
  const policyDigest = (p: PolicyInfo) =>
    hash(
      canonicalJson({
        version: p.version,
        signed: p.signed,
        managed: p.managed,
        repository: p.repository,
        project: p.project,
        extensions: p.extensions,
        degraded: p.degraded,
        dlp: p.dlp,
      }),
    );
  const audit = async (lease: Lease, decision: SyncDecision, actor = lease.c) =>
    market.reportHoron(lease.version, lease.event, decision, actor.core).catch(() => undefined);
  const view = (here: WindowContext, c: Conversation): HoronSyncView => {
    const lease = leases.get(here);
    const guard = guards.get(guardKey(c));
    if (!lease || lease.c !== c || !current(lease)) {
      if (lease) forget(lease);
      if (guard) guard.stale = true;
      return { status: guard ? "stale" : "idle", guard: !!guard, guardStale: !!guard };
    }
    if (!lease.value) return { status: "invalid", guard: !!guard, guardStale: !!guard?.stale };
    return {
      status: lease.mode,
      guard: !!guard,
      guardStale: !!guard?.stale,
      token: lease.token,
      source: lease.source,
      updatedAt: lease.updatedAt,
      data: lease.value.data,
    };
  };
  const refresh = (lease: Lease): Promise<void> => {
    if (lease.reading) return lease.reading;
    const task = runIn(lease.here, () =>
      runForProject(lease.project, async () => {
        if (!current(lease) || !(await lease.allowed())) {
          forget(lease);
          await audit(lease, "syncStopped");
          return;
        }
        const policy = policyNow();
        const next = policy ? await read(lease, policy) : undefined;
        if (!current(lease)) {
          forget(lease);
          return;
        }
        const previous = lease.value;
        if (!next || (lease.event === "Rules") !== (next.data.kind === "rules")) {
          if (lease.event === "Rules") forget(lease);
          else if (previous) {
            delete lease.value;
            lease.token = randomUUID();
          }
          if (previous) await audit(lease, "syncRefused");
          return;
        }
        if (previous?.digest === next.digest) return;
        if (lease.event === "Rules") {
          forget(lease);
          await audit(lease, "syncStopped");
          return;
        }
        lease.value = next;
        lease.token = randomUUID();
        lease.updatedAt = Date.now();
        await audit(lease, "syncUpdated");
      }),
    );
    lease.reading = task.finally(() => {
      lease.reading = undefined;
    });
    return lease.reading;
  };
  const schedule = (lease: Lease) => {
    if (!current(lease)) {
      forget(lease);
      return;
    }
    lease.timer = setTimeout(() => {
      void refresh(lease)
        .catch(() => forget(lease))
        .finally(() => schedule(lease));
    }, POLL).unref();
  };
  handle(
    "horon:sync",
    async (session: unknown, command: unknown, token: unknown): Promise<HoronSyncReply | null> => {
      const here = ctx(),
        c = here.active;
      if (!c || c.id !== session || here.workspace !== c.project || c.rewinding) return null;
      await c.boot;
      if (here.active !== c || c.rewinding) return null;
      const reply = (state: HoronSyncView): HoronSyncReply => ({ state });
      if (command === "disconnect") {
        const prior = guards.get(guardKey(c))?.lease ?? leases.get(here);
        disconnectHoronScope(c);
        if (prior?.c === c) await audit(prior, "syncStopped", c);
        return reply(view(here, c));
      }
      if (command === "state") {
        const lease = leases.get(here);
        if (lease && !(await lease.allowed())) forget(lease);
        return reply(view(here, c));
      }
      if (command === "pick") {
        if (!here.window) return null;
        const old = leases.get(here);
        if (old) forget(old);
        const policy = policyNow();
        const entry = await market.activeHoron(policyNow);
        if (!entry || !policy || here.active !== c)
          return reply({ status: "denied", guard: guards.has(guardKey(c)) });
        const opening = here.opening;
        const selected = await dialog.showOpenDialog(here.window, {
          title: t("horon.sync.pick"),
          defaultPath: c.root,
          properties: ["openFile"],
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (selected.canceled || !selected.filePaths[0]) return reply(view(here, c));
        try {
          const file = resolve(selected.filePaths[0]);
          const root = await realpath(c.root);
          const actualProject = await realpath(c.project);
          const actual = await realpath(file);
          if (
            !/\.json$/i.test(file) ||
            /^[\\/]{2}/.test(file) ||
            !inside(root, file) ||
            !same(file, actual) ||
            !same(root, c.root) ||
            !same(actualProject, c.project) ||
            here.active !== c ||
            here.opening !== opening
          )
            return reply({ status: "invalid", guard: guards.has(guardKey(c)) });
          const pinned = policyDigest(policy);
          const lease: Lease = {
            here,
            c,
            opening,
            root: c.root,
            project: c.project,
            source: relative(root, file).split(sep).join("/"),
            file,
            marketDigest: entry.digest,
            policyDigest: pinned,
            version: entry.version,
            mode: "preview",
            expires: Date.now() + PREVIEW_TTL,
            token: randomUUID(),
            updatedAt: Date.now(),
            event: "Context",
            timer: undefined,
            reading: undefined,
            record: (decision, actor) => audit(lease, decision, actor),
            allowed: async () => {
              try {
                if (!current(lease)) return false;
                if (
                  !same(await realpath(lease.project), lease.project) ||
                  !same(await realpath(lease.root), lease.root)
                )
                  return false;
                const latest = policyNow();
                return (
                  !!latest &&
                  policyDigest(latest) === lease.policyDigest &&
                  (await market.activeHoron(policyNow))?.digest === lease.marketDigest &&
                  current(lease)
                );
              } catch {
                return false;
              }
            },
          };
          leases.set(here, lease);
          const value = await read(lease, policy);
          if (!value || !current(lease)) {
            forget(lease);
            return reply({ status: "invalid", guard: guards.has(guardKey(c)) });
          }
          lease.value = value;
          lease.event = value.data.kind === "rules" ? "Rules" : "Context";
          lease.timer = setTimeout(() => forget(lease), PREVIEW_TTL).unref();
          return reply(view(here, c));
        } catch {
          return reply({ status: "invalid", guard: guards.has(guardKey(c)) });
        }
      }
      const lease = leases.get(here);
      if (!lease || lease.c !== c || !current(lease)) return reply(view(here, c));
      if (command === "refresh") {
        if (lease.mode === "active") await refresh(lease);
        return reply(view(here, c));
      }
      if (
        (command !== "authorize" && command !== "reference") ||
        token !== lease.token ||
        !lease.value
      )
        return reply(view(here, c));
      const old = lease.value;
      const policy = policyNow();
      const value = policy ? await read(lease, policy) : undefined;
      if (
        !value ||
        value.digest !== old.digest ||
        !current(lease) ||
        token !== lease.token ||
        !(await lease.allowed())
      ) {
        forget(lease);
        return reply({ status: "stale", guard: guards.has(guardKey(c)) });
      }
      if (command === "authorize" && lease.mode === "preview") {
        if (lease.timer) clearTimeout(lease.timer);
        if (value.data.kind === "rules") {
          if (!guards.has(guardKey(c)) && guards.size >= MAX_GUARDS)
            return reply({ status: "denied", guard: false });
          guards.set(guardKey(c), {
            lease,
            tools: new Set(value.data.snapshot.tools),
            snapshot: value.data.snapshot,
            stale: false,
          });
        }
        lease.mode = "active";
        lease.expires = Date.now() + GRANT_TTL;
        lease.token = randomUUID();
        schedule(lease);
        await audit(lease, "syncAuthorized");
      } else if (
        command === "reference" &&
        lease.mode === "active" &&
        value.data.kind === "output" &&
        value.data.output.kind !== "diagnostic"
      ) {
        const output = value.data.output;
        lease.token = randomUUID();
        await market.reportHoron(lease.version, output.event, "referenced", c.core);
        if (!current(lease) || !(await lease.allowed())) return reply(view(here, c));
        return {
          state: view(here, c),
          attachment: { kind: "file", name: "Horon-context.txt", text: horonSyncReference(output) },
        };
      }
      return reply(view(here, c));
    },
  );
}
