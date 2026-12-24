import { app, type BrowserWindow, dialog } from "electron";
import type { DevLiveAction, DevLiveState, MarketDevAction } from "../market-dev.js";
import { ctx, handle, runIn, type WindowContext } from "./context.js";
import { hookDebug } from "./hook-debug.js";
import { t } from "./i18n.js";
import { DevelopmentBench } from "./market-dev.js";

export function registerMarketDev(allowed: () => Promise<boolean>) {
  const benches = new WeakMap<BrowserWindow, DevelopmentBench>();
  type Scope = { project: string; sessionId: string };
  type Owner = {
    window: BrowserWindow;
    context: WindowContext;
    scope: Scope;
    key: string;
    checking: boolean;
  };
  const windowOwners = new Map<BrowserWindow, Owner>();
  const scopeOwners = new Map<string, Owner>();
  const scopeAt = (here: WindowContext): Scope | undefined => {
    const active = here.active;
    return active && here.workspace === active.project
      ? { project: active.project, sessionId: active.id }
      : undefined;
  };
  const keyOf = (scope: Scope) => JSON.stringify([scope.project, scope.sessionId]);
  function release(owner: Owner) {
    if (windowOwners.get(owner.window) !== owner) return;
    windowOwners.delete(owner.window);
    scopeOwners.delete(owner.key);
    hookDebug.detach(owner.scope);
  }
  const view = (scopeReady: boolean, available: boolean, ownedElsewhere = false): DevLiveState => ({
    scopeReady,
    allowed: available,
    attached: false,
    breakpoints: [],
    traces: [],
    ...(ownedElsewhere ? { ownedElsewhere: true } : {}),
  });
  const watch = setInterval(() => {
    for (const owner of [...windowOwners.values()]) {
      const scope = scopeAt(owner.context);
      if (owner.window.isDestroyed() || !scope || keyOf(scope) !== owner.key) {
        release(owner);
        continue;
      }
      if (owner.checking) continue;
      owner.checking = true;
      void runIn(owner.context, allowed)
        .then((ok) => {
          if (!ok) release(owner);
        })
        .catch(() => release(owner))
        .finally(() => {
          owner.checking = false;
        });
    }
  }, 500);
  watch.unref();
  const actions = new Set<unknown>([
    "state",
    "enable",
    "disable",
    "loadDir",
    "loadPack",
    "reload",
    "save",
    "simulate",
    "clear",
  ]);
  handle("market:dev", async (action: unknown, tool: unknown) => {
    const window = ctx().window;
    if (!window || !actions.has(action)) return { allowed: false, enabled: false, logs: [] };
    let bench = benches.get(window);
    if (!bench) {
      bench = new DevelopmentBench({
        allowed,
        version: app.getVersion(),
        pick: async (kind) => {
          const chosen = await dialog.showOpenDialog(window, {
            title: t(kind === "directory" ? "market.dev.loadDir" : "market.dev.loadPack"),
            properties: [kind === "directory" ? "openDirectory" : "openFile"],
            ...(kind === "package" ? { filters: [{ name: "JSON", extensions: ["json"] }] } : {}),
          });
          return chosen.canceled ? undefined : chosen.filePaths[0];
        },
        save: async (defaultPath) => {
          const chosen = await dialog.showSaveDialog(window, {
            title: t("market.dev.save"),
            defaultPath,
            filters: [{ name: "JSON", extensions: ["json"] }],
          });
          return chosen.canceled ? undefined : chosen.filePath;
        },
      });
      benches.set(window, bench);
      window.once("closed", () => {
        const owner = windowOwners.get(window);
        if (owner) release(owner);
      });
    }
    if (action === "disable") {
      const owner = windowOwners.get(window);
      if (owner) release(owner);
    }
    return bench.run(action as MarketDevAction, tool);
  });
  const liveActions = new Set<unknown>([
    "state",
    "attach",
    "detach",
    "continue",
    "stop",
    "clear",
    "replay",
  ]);
  handle("market:devLive", async (action: unknown, input: unknown): Promise<DevLiveState> => {
    const here = ctx();
    const window = here.window;
    if (!window || !liveActions.has(action)) return view(false, false);
    const owner = windowOwners.get(window);
    const scope = scopeAt(here);
    const key = scope && keyOf(scope);
    if (owner && owner.key !== key) release(owner);
    if (!scope || !key) return view(false, false);
    const bench = benches.get(window);
    const benchState = await bench?.run("state");
    const scopeNow = scopeAt(here);
    const valid =
      benchState?.enabled &&
      benchState.allowed &&
      !window.isDestroyed() &&
      scopeNow &&
      keyOf(scopeNow) === key;
    if (!valid) {
      const previous = windowOwners.get(window);
      if (previous) release(previous);
      return view(true, false);
    }
    if (scopeOwners.has(key) && scopeOwners.get(key)?.window !== window)
      return view(true, false, true);
    if (action === "attach") {
      const next = hookDebug.attach(scope, input, true);
      if (next.attached) {
        const existing = windowOwners.get(window);
        if (existing && existing.key !== key) release(existing);
        const bound: Owner = { window, context: here, scope, key, checking: false };
        windowOwners.set(window, bound);
        scopeOwners.set(key, bound);
      }
      return { ...next, scopeReady: true };
    }
    const bound = windowOwners.get(window);
    if (!bound || bound.key !== key) return view(true, true);
    const request = action as DevLiveAction;
    if (request === "detach") {
      release(bound);
      return view(true, true);
    }
    const state =
      request === "continue" || request === "stop"
        ? hookDebug.resume(scope, input, request === "continue" ? "continue" : "cancel", true)
        : request === "clear"
          ? hookDebug.clear(scope, true)
          : request === "replay"
            ? hookDebug.replay(scope, input, true)
            : hookDebug.state(scope, true);
    return { ...state, scopeReady: true };
  });
}
