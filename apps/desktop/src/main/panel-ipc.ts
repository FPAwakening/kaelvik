import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { ClipboardItem, clipboard, dialog, nativeImage, shell } from "electron";
import type { Bridge } from "../shared.js";
import { browserFor } from "./agent-browser.js";
import { browserAddress } from "./browser-address.js";
import { listVisits } from "./browser-history.js";
import { type Conversation, ctx, handle } from "./context.js";
import { t } from "./i18n.js";
import type { SettingsStore } from "./settings.js";

/** Opening a session asks for the file list twice (jump, then fill); the walk also honours .gitignore, so a big project is not free. Serve a fresh answer for a few seconds and share one in-flight walk. */
const FILE_LIST_TTL = 3_000;
const fileLists = new WeakMap<Conversation, { at: number; list: Promise<string[]> }>();
const edits = new WeakMap<Conversation, { path: string; tag?: string; ticket?: string }>();

async function workspaceReady(c: Conversation): Promise<boolean> {
  try {
    await c.boot;
    return ctx().active === c;
  } catch {
    return false;
  }
}

export function registerPanelIpc(settings: SettingsStore): void {
  handle("workspace:files", async (sessionId?: unknown) => {
    const c = ctx().active;
    if (c === undefined || (sessionId !== undefined && c.id !== sessionId)) return [];
    if (!(await workspaceReady(c))) return [];
    const cached = fileLists.get(c);
    if (cached !== undefined && Date.now() - cached.at < FILE_LIST_TTL) return cached.list;
    const list = c.core
      .invoke(
        { id: "mentions", name: "file_find", arguments: { glob: "**/*" } },
        AbortSignal.timeout(15_000),
      )
      .then((outcome) =>
        outcome === undefined || outcome.isError
          ? []
          : outcome.content
              .split("\n")
              .filter((line) => line !== "" && !line.startsWith("…") && !line.endsWith("/")),
      )
      .catch(() => [] as string[]);
    fileLists.set(c, { at: Date.now(), list });
    return list;
  });
  const previewFile = async (
    path: unknown,
    sessionId?: unknown,
    expectedTag?: string,
  ): ReturnType<Bridge["previewFile"]> => {
    const c = ctx().active;
    if (
      typeof path !== "string" ||
      path.trim() === "" ||
      c === undefined ||
      (sessionId !== undefined && c.id !== sessionId)
    ) {
      return { ok: false as const, error: t("panel.unavailable") };
    }
    const request = { path };
    edits.set(c, request);
    if (!(await workspaceReady(c)) || edits.get(c) !== request) {
      return { ok: false as const, error: t("panel.unavailable") };
    }
    const outcome = await c.core
      .invoke(
        { id: "panel-preview", name: "file_read", arguments: { path, format: "preview" } },
        AbortSignal.timeout(10_000),
      )
      .catch(() => undefined);
    if (
      outcome === undefined ||
      outcome.isError ||
      ctx().active !== c ||
      edits.get(c) !== request
    ) {
      return { ok: false as const, error: t("panel.file.readFail") };
    }
    if (outcome.images !== undefined) return { ok: false as const, error: t("panel.file.binary") };
    let data: unknown;
    try {
      data = JSON.parse(outcome.content);
    } catch {
      return { ok: false as const, error: t("panel.file.readFail") };
    }
    if (
      typeof data !== "object" ||
      data === null ||
      !("text" in data) ||
      typeof data.text !== "string" ||
      !("totalLines" in data) ||
      typeof data.totalLines !== "number" ||
      !Number.isSafeInteger(data.totalLines) ||
      data.totalLines < 0 ||
      !("complete" in data) ||
      typeof data.complete !== "boolean"
    ) {
      return { ok: false as const, error: t("panel.file.readFail") };
    }
    const preview = {
      ok: true as const,
      text: data.text,
      totalLines: data.totalLines,
      truncated: !data.complete,
    };
    if (
      !data.complete ||
      !("tag" in data) ||
      typeof data.tag !== "string" ||
      !/^[0-9a-f]{8}$/.test(data.tag)
    ) {
      return preview;
    }
    if (expectedTag !== undefined && data.tag !== expectedTag) {
      return { ok: false, error: t("panel.file.stale") };
    }
    const ticket = randomUUID();
    edits.set(c, { path, tag: data.tag, ticket });
    return { ...preview, revision: data.tag, ticket };
  };
  handle("workspace:preview", (path: unknown, sessionId?: unknown) => previewFile(path, sessionId));
  handle("workspace:write", async (path: unknown, content: unknown, ticket: unknown) => {
    const c = ctx().active;
    if (typeof path !== "string" || typeof content !== "string" || c === undefined) {
      return { ok: false as const, error: t("panel.unavailable") };
    }
    const edit = edits.get(c);
    if (
      typeof ticket !== "string" ||
      edit?.tag === undefined ||
      edit.path !== path ||
      edit.ticket !== ticket
    ) {
      return { ok: false as const, error: t("panel.file.stale") };
    }
    // Consume the receipt before yielding. The core checks its version under the file lock.
    const pending = { path };
    edits.set(c, pending);
    const outcome = await c.core
      .invoke(
        { id: "panel-edit", name: "file_write", arguments: { path, content, tag: edit.tag } },
        AbortSignal.timeout(10_000),
      )
      .catch(() => undefined);
    if (outcome === undefined) return { ok: false as const, error: t("panel.file.writeFail") };
    if (outcome.isError) {
      // A retry may use a fresh receipt for the draft's original version, never for a newer one.
      if (ctx().active !== c || edits.get(c) !== pending) {
        return { ok: false as const, error: t("panel.file.stale") };
      }
      const check = await previewFile(path, c.id, edit.tag);
      if (!check.ok || check.ticket === undefined) {
        return { ok: false as const, error: t("panel.file.stale") };
      }
      return {
        ok: false as const,
        error: outcome.content.split("\n")[0] || t("panel.file.writeFail"),
        retryTicket: check.ticket,
      };
    }
    if (edits.get(c) === pending) edits.delete(c);
    return { ok: true as const };
  });
  handle("terminal:run", async (command: unknown) => {
    // The panel's terminal is the agent's own shell: every line runs through the
    // security core, confined and audited exactly as if the agent had run it.
    const core = ctx().active?.core ?? ctx().gateway;
    if (typeof command !== "string" || command.trim() === "" || core === undefined) {
      return { ok: false as const, output: t("panel.unavailable") };
    }
    const outcome = await core
      .invoke(
        {
          id: `term-${Date.now()}`,
          name: "shell_run",
          arguments: { command, timeout_seconds: 120 },
        },
        AbortSignal.timeout(130_000),
      )
      .catch((error: unknown) => ({
        isError: true,
        content: error instanceof Error ? error.message : String(error),
      }));
    return { ok: outcome.isError !== true, output: outcome.content };
  });
  const paneBrowser = (sessionId?: unknown) => {
    const c = ctx().active;
    if (sessionId !== undefined && sessionId !== c?.id) return undefined;
    const browser = c?.browser;
    return browser?.started === true ? browser : undefined;
  };
  const ensureBrowser = async (sessionId: unknown) => {
    const c = ctx().active;
    if (c === undefined || (sessionId !== undefined && sessionId !== c.id)) return undefined;
    if (!(await workspaceReady(c))) return undefined;
    return browserFor(c, settings.browserPersist);
  };
  handle("browser:info", async (rawTab: unknown, sessionId?: unknown) => {
    const browser = paneBrowser(sessionId);
    if (browser === undefined) return { ok: false as const };
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    const [info, tabs] = await Promise.all([
      browser.paneInfo(tab).catch(() => undefined),
      browser.paneTabs().catch(() => []),
    ]);
    if (info === undefined || browser !== paneBrowser(sessionId)) return { ok: false as const };
    const handoff = browser.paneHandoff;
    return { ok: true as const, ...info, tabs, ...(handoff ? { handoff } : {}) };
  });
  handle("browser:takeover", (sessionId: unknown, tab: unknown) => {
    const c = ctx().active;
    if (!c || c.id !== sessionId || typeof tab !== "string" || !c.browser?.paneTakeOver(tab))
      return false;
    if (c.running) {
      c.paused = true;
      c.running.abort();
    }
    return true;
  });
  handle("browser:bind", async (sessionId: unknown, tab: unknown, navId: unknown) => {
    const c = ctx().active;
    const browser = paneBrowser(sessionId);
    if (
      !c ||
      !browser ||
      c.id !== sessionId ||
      c.running ||
      typeof tab !== "string" ||
      typeof navId !== "number"
    )
      return false;
    if (!(await workspaceReady(c))) return false;
    return browser
      .paneBindTab(tab, navId, () => paneBrowser(sessionId) === browser && !c.running)
      .catch(() => false);
  });
  // The pane's hole in window DIP: pin the asked tab's embedded page into it, or park it
  // (null rect) when the pane wants nothing drawn. The page keeps running either way.
  handle("browser:bounds", async (raw: unknown) => {
    const window = ctx().window;
    if (window === undefined || window.isDestroyed()) return { ok: false as const };
    const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const browser = paneBrowser(input.sessionId);
    if (!browser) return { ok: false as const };
    const tab = typeof input.tab === "string" && input.tab !== "" ? input.tab : undefined;
    const rect =
      typeof input.rect === "object" && input.rect !== null
        ? (input.rect as { x?: unknown; y?: unknown; width?: unknown; height?: unknown })
        : undefined;
    const num = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    browser.panePresent(
      tab,
      rect === undefined
        ? null
        : { x: num(rect.x), y: num(rect.y), width: num(rect.width), height: num(rect.height) },
      input.dark === true,
    );
    browser.onFileWant = (nodeId, mode) => {
      if (!window.isDestroyed()) window.webContents.send("browser:filewant", { nodeId, mode });
    };
    return { ok: true as const };
  });
  // The pane is gone (tab switch, conversation switch, overlay): park every embedded page.
  handle("browser:hide", async (sessionId?: unknown) => {
    const browser = paneBrowser(sessionId);
    if (browser === undefined) return;
    browser.onFileWant = undefined;
    browser.paneHide();
  });
  // The page asked for a file: the person picks one (native dialog) or dismisses it.
  handle("browser:pickfile", async (raw: unknown) => {
    const browser = paneBrowser();
    const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const nodeId = typeof input.nodeId === "number" ? input.nodeId : 0;
    let path = typeof input.path === "string" && input.path !== "" ? input.path : undefined;
    if (browser === undefined || nodeId === 0) return { ok: false as const };
    if (path === undefined) {
      const window = ctx().window;
      const root = ctx().active?.root;
      if (window === undefined || root === undefined) return { ok: false as const };
      const picked = await dialog.showOpenDialog(window, {
        defaultPath: root,
        properties: ["openFile"],
      });
      path = picked.canceled ? undefined : picked.filePaths[0];
      if (path === undefined) {
        await browser.paneGiveFile(nodeId, undefined).catch(() => undefined);
        return { ok: true as const };
      }
    }
    const error = await browser.paneGiveFile(nodeId, path).catch(() => "failed");
    return error === undefined ? { ok: true as const } : { ok: false as const, error };
  });
  handle("browser:dismissfile", async (raw: unknown) => {
    const browser = paneBrowser();
    const nodeId =
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as { nodeId?: unknown }).nodeId === "number"
        ? ((raw as { nodeId: number }).nodeId as number)
        : 0;
    if (browser === undefined || nodeId === 0) return { ok: false as const };
    await browser.paneGiveFile(nodeId, undefined).catch(() => undefined);
    return { ok: true as const };
  });
  // The pane's own tab management: new blank tab, close the named one.
  handle("browser:tabnew", async (sessionId?: unknown) => {
    const browser = await ensureBrowser(sessionId);
    if (browser === undefined) return { ok: false as const };
    const id = await browser.paneNewTab().catch(() => undefined);
    return id === undefined ? { ok: false as const } : { ok: true as const, id };
  });
  handle("browser:tabclose", async (rawTab: unknown) => {
    const browser = paneBrowser();
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    if (browser === undefined || tab === undefined) return { ok: false as const };
    const error = await browser.paneCloseTab(tab).catch(() => "failed");
    return error === undefined ? { ok: true as const } : { ok: false as const, error };
  });
  // Ctrl-F in the pane: window.find inside the viewed tab; empty text clears the selection.
  handle("browser:find", async (raw: unknown) => {
    const browser = paneBrowser();
    const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    if (browser === undefined || typeof input.text !== "string") return { ok: false as const };
    const tab = typeof input.tab === "string" && input.tab !== "" ? input.tab : undefined;
    const found = await browser.paneFind(tab, input.text).catch(() => undefined);
    return found === undefined ? { ok: false as const } : { ok: true as const, found };
  });
  // Person-facing extras: the page in their own browser, the current frame on the clipboard.
  handle("browser:openext", async (rawTab: unknown) => {
    const browser = paneBrowser();
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    const info =
      browser === undefined ? undefined : await browser.paneInfo(tab).catch(() => undefined);
    const url = info?.url;
    if (url === undefined || !/^https?:\/\//i.test(url)) return { ok: false as const };
    await shell.openExternal(url).catch(() => undefined);
    return { ok: true as const };
  });
  handle("browser:copyframe", async (rawTab: unknown) => {
    const browser = paneBrowser();
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    const png =
      browser === undefined ? undefined : await browser.paneCapturePng(tab).catch(() => undefined);
    if (png === undefined) return { ok: false as const };
    const bytes = new Uint8Array(Buffer.from(png, "base64"));
    const wrote = await clipboard
      .write([new ClipboardItem({ "image/png": new Blob([bytes]) })])
      .then(() => true)
      .catch(() => false);
    return wrote ? { ok: true as const } : { ok: false as const };
  });
  handle("browser:status", async (sessionId?: unknown) => {
    const browser = paneBrowser(sessionId);
    if (browser === undefined) return { running: false as const, tabs: 0 };
    return { running: true as const, tabs: (await browser.paneTabs().catch(() => [])).length };
  });
  handle("browser:history", () => {
    const project = ctx().active?.project;
    return { ok: true as const, items: project === undefined ? [] : listVisits(project) };
  });
  handle("browser:navigate", async (rawUrl: unknown, rawTab: unknown, sessionId?: unknown) => {
    const url = typeof rawUrl === "string" ? browserAddress(rawUrl) : undefined;
    if (url === undefined) return { ok: false as const, error: t("panel.preview.invalid") };
    const browser = await ensureBrowser(sessionId);
    if (browser === undefined) {
      return { ok: false as const, error: t("panel.unavailable") };
    }
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    const outcome = await browser.paneNavigate(tab, url);
    if (!outcome.isError) return { ok: true as const };
    const reason = outcome.details?.navigationError;
    if (reason === "blocked")
      return { ok: false as const, blocked: true, error: t("panel.preview.blocked") };
    const code =
      typeof reason === "string" ? /^net::(ERR_[A-Z0-9_]+)$/.exec(reason)?.[1] : undefined;
    const error =
      code === undefined
        ? t("panel.preview.failed")
        : code === "ERR_CONNECTION_REFUSED"
          ? t("panel.preview.refused", { code })
          : t("panel.preview.network", { code });
    return { ok: false as const, error };
  });
  handle("browser:action", async (rawAction: unknown, rawTab: unknown, sessionId?: unknown) => {
    const browser = paneBrowser(sessionId);
    if (browser === undefined) return { ok: false as const };
    const tab = typeof rawTab === "string" && rawTab !== "" ? rawTab : undefined;
    const done =
      rawAction === "back"
        ? await browser.paneGo(tab, true)
        : rawAction === "forward"
          ? await browser.paneGo(tab, false)
          : rawAction === "reload"
            ? await browser.paneReload(tab)
            : false;
    return { ok: done };
  });
  handle("browser:input", async (raw: unknown) => {
    const browser = paneBrowser();
    if (browser === undefined || typeof raw !== "object" || raw === null) {
      return { ok: false as const };
    }
    const input = raw as Record<string, unknown>;
    const tab = typeof input.tab === "string" && input.tab !== "" ? input.tab : undefined;
    const num = (name: string) =>
      typeof input[name] === "number" && Number.isFinite(input[name] as number)
        ? (input[name] as number)
        : undefined;
    const point =
      num("x") !== undefined && num("y") !== undefined
        ? { x: num("x") as number, y: num("y") as number }
        : undefined;
    const button = input.button === "right" ? ("right" as const) : undefined;
    const pointer = {
      ...point,
      ...(button === undefined ? {} : { button }),
    } as { x: number; y: number; button?: "right" };
    let error: string | undefined = "unknown input";
    if (point !== undefined) {
      if (input.kind === "click") {
        error = await browser.paneInput(tab, { kind: "click", ...pointer });
      } else if (input.kind === "down") {
        error = await browser.paneInput(tab, { kind: "down", ...pointer });
      } else if (input.kind === "up") {
        error = await browser.paneInput(tab, { kind: "up", ...pointer });
      } else if (input.kind === "move") {
        error = await browser.paneInput(tab, { kind: "move", ...point });
      } else if (input.kind === "wheel") {
        error = await browser.paneInput(tab, {
          kind: "wheel",
          ...point,
          dx: num("dx") ?? 0,
          dy: num("dy") ?? 0,
        });
      } else if (input.kind === "drag" && num("toX") !== undefined && num("toY") !== undefined) {
        error = await browser.paneInput(tab, {
          kind: "drag",
          ...point,
          toX: num("toX") as number,
          toY: num("toY") as number,
        });
      }
    } else if (input.kind === "key" && typeof input.key === "string") {
      error = await browser.paneInput(tab, { kind: "key", key: input.key });
    } else if (input.kind === "text" && typeof input.text === "string") {
      error = await browser.paneInput(tab, { kind: "text", text: input.text });
    } else if (input.kind === "zoom") {
      error = await browser.paneZoom(tab, num("dir") ?? 0).catch(() => "failed");
    } else if (input.kind === "copy") {
      const text = await browser.paneCopy(tab).catch(() => "");
      return { ok: true as const, text };
    }
    return error === undefined ? { ok: true as const } : { ok: false as const, error };
  });

  /**
   * Shows a file the agent mentioned in the system's file manager. Only a file
   * the security core would list (so nothing hidden or outside the project) is
   * shown, and it is only revealed, never opened or run.
   */
  handle("workspace:reveal", async (path: unknown) => {
    const core = ctx().active?.core ?? ctx().gateway;
    const root = ctx().active?.root ?? ctx().workspace;
    if (typeof path !== "string" || core === undefined || root === undefined) return false;
    const wanted = path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (wanted === "" || wanted.includes("..")) return false;
    const outcome = await core
      .invoke(
        { id: "reveal", name: "file_find", arguments: { glob: wanted } },
        AbortSignal.timeout(10_000),
      )
      .catch(() => undefined);
    if (outcome === undefined || outcome.isError) return false;
    if (!outcome.content.split("\n").includes(wanted)) return false;
    const full = resolve(root, wanted);
    if (!full.startsWith(resolve(root)) || !existsSync(full)) return false;
    shell.showItemInFolder(full);
    return true;
  });

  handle("clipboard:write", (text: unknown) => {
    if (typeof text !== "string" || text === "") return false;
    clipboard.writeText(text);
    return true;
  });

  // Reading the clipboard goes through the main process too: the renderer's
  // permission handler refuses navigator.clipboard.
  handle("clipboard:read", () => clipboard.readText());

  handle("clipboard:image", async (dataUrl: unknown) => {
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) return false;
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) return false;
    return clipboard
      .write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(image.toPNG())]) })])
      .then(() => true)
      .catch(() => false);
  });

  /** Opens the project folder itself, or a folder/file inside it, in the system
   * file manager. The target must stay inside the workspace after symlinks are resolved. */
  handle("workspace:open-folder", async (path: unknown) => {
    const root = ctx().active?.root ?? ctx().workspace;
    if (root === undefined) return false;
    const wanted = typeof path === "string" ? path.replace(/\\/g, "/").replace(/^\.\//, "") : "";
    if (wanted.includes("..")) return false;
    const full = resolve(root, wanted);
    const within = (base: string, target: string) => {
      const rel = relative(base, target);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    };
    try {
      const realRoot = realpathSync(root);
      const realTarget = realpathSync(full);
      if (!within(realRoot, realTarget)) return false;
      if (!statSync(realTarget).isDirectory()) {
        shell.showItemInFolder(realTarget);
        return true;
      }
      return (await shell.openPath(realTarget)) === "";
    } catch {
      return false;
    }
  });
}
