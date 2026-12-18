/** The desktop's embedded browser engine: each tab is a real page drawn inside the app window. */

import { once } from "node:events";
import { basename, join } from "node:path";
import type { BrowserDriver, PageTab, PaneRect } from "@kaelvik/agent-runtime";
import {
  BrowserWindow,
  type DownloadItem,
  type Session,
  View,
  type WebContents,
  WebContentsView,
} from "electron";

interface GuestTab extends PageTab {
  /** The page itself: it renders in whichever window holds `surface`. */
  view: WebContentsView;
  /** The clip surface that owns the page and sits at the pane's rect. */
  surface: View;
  /** Whether the surface is on the visible window rather than the parked one. */
  presented: boolean;
  navId: number;
  popup?: string;
}

/** A window that never shows, holding parked pages so they keep rendering and taking input. */
const parked: { window: BrowserWindow | undefined } = { window: undefined };
const downloadsByPage = new WeakMap<WebContents, (item: DownloadItem) => boolean>();
const watched = new WeakSet<Session>();
/**
 * Input commands in flight through a page's debugger. What they dispatch
 * arrives at the same input hooks as the person's own mouse and keys; the
 * hooks let it by, since whoever sent the command was already checked.
 */
const dispatching = new WeakMap<WebContents, number>();

/**
 * Which conversation's core a page's requests answer to, by its webContents
 * id. Pages of several conversations share the persist partition's session,
 * and a session can carry only one proxy — so instead of a proxy there is no
 * shared state at all: every request is adjudicated for the page that makes
 * it, against the core that owns that page right now. A core that exits never
 * leaves a dead endpoint behind, and one conversation's rules never police
 * another's pages.
 */
const requestOwners = new Map<
  number,
  (host: string, url: string, targetId: string) => Promise<boolean>
>();
/** The sessions already carrying the adjudication handler; one handler serves every page in the session. */
const adjudicatedSessions = new WeakSet<Session>();

/** Loopback faces no adjudication, as it never went through the proxy either: the agent's own previewed servers. */
function loopback(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.startsWith("127.") ||
    host === "[::1]"
  );
}

/**
 * Installs the session's one request handler. Every request is asked of the
 * page owner's core; a page with no owner, or no core, cannot fetch — without
 * a policy there is nothing to apply, so the browser fails closed rather than
 * opening a direct route.
 */
function adjudicateSession(ses: Session): void {
  if (adjudicatedSessions.has(ses)) return;
  adjudicatedSessions.add(ses);
  // Routing and adjudication are separate concerns: where the network itself
  // requires an upstream proxy the session routes through it — one setting,
  // the same for every conversation, so nothing here is shared state — while
  // what may be fetched is decided per request below.
  const upstream = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
    .map((name) => process.env[name])
    .find((value) => value !== undefined && value.trim() !== "");
  if (upstream !== undefined) {
    void ses
      .setProxy({ proxyRules: upstream.trim(), proxyBypassRules: "localhost,127.0.0.1,[::1]" })
      .catch(() => undefined);
  }
  ses.webRequest.onBeforeRequest((details, callback) => {
    let parsed: URL;
    try {
      parsed = new URL(details.url);
    } catch {
      callback({ cancel: true });
      return;
    }
    // Only web traffic is adjudicated; anything else the session carries is not the agent's pages' doing.
    if (!/^https?:$|^wss?:$/.test(parsed.protocol)) {
      callback({});
      return;
    }
    const host = parsed.hostname.toLowerCase();
    if (loopback(host)) {
      callback({});
      return;
    }
    const owner =
      details.webContents === undefined ? undefined : requestOwners.get(details.webContents.id);
    if (owner === undefined) {
      callback({ cancel: true });
      return;
    }
    owner(host, details.url, `page-${details.webContents?.id ?? 0}`)
      .then((allowed) => callback(allowed ? {} : { cancel: true }))
      .catch(() => callback({ cancel: true }));
  });
}

function parkedWindow(): BrowserWindow {
  if (parked.window !== undefined && !parked.window.isDestroyed()) return parked.window;
  const window = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: { backgroundThrottling: false },
  });
  window.on("closed", () => {
    if (parked.window === window) parked.window = undefined;
  });
  parked.window = window;
  return window;
}

export class ElectronBrowserCore implements BrowserDriver {
  readonly #partition: string | undefined;
  readonly #window: () => BrowserWindow | undefined;
  readonly #changed: () => void;
  readonly #locked: (targetId: string, wheel: boolean) => boolean;
  readonly #adjudicate:
    | ((host: string, url: string, targetId: string) => Promise<boolean>)
    | undefined;
  #pending: NodeJS.Immediate | undefined;
  #closed = false;
  readonly #tabs = new Map<string, GuestTab>();
  readonly #downloads: { file: string; url: string; bytes: number; done: boolean }[] = [];
  onDownload: ((file: string, url: string, bytes: number) => void) | undefined;
  #downloadsDir: string | undefined;

  constructor(options: {
    partition?: string | undefined;
    window: () => BrowserWindow | undefined;
    changed: () => void;
    /** Whether the person's own input into a presented page is dropped; `wheel` marks scrolling, which only looks. */
    locked: (targetId: string, wheel: boolean) => boolean;
    /**
     * Whether the owning core permits a destination, asked of every request
     * every page of this driver makes. Per request rather than per session:
     * conversations share the persist partition, so a session-wide proxy would
     * answer to whichever conversation set it last — and die with its core.
     */
    adjudicate?: (host: string, url: string, targetId: string) => Promise<boolean>;
  }) {
    this.#partition = options.partition;
    this.#window = options.window;
    this.#changed = options.changed;
    this.#locked = options.locked;
    this.#adjudicate = options.adjudicate;
  }

  #notify(): void {
    if (this.#pending !== undefined || this.#closed) return;
    this.#pending = setImmediate(() => {
      this.#pending = undefined;
      this.#changed();
    });
  }

  get available(): boolean {
    return true;
  }

  get up(): boolean {
    return !this.#closed;
  }

  ensure(): Promise<unknown> {
    // Nothing to prepare: adjudication is installed with the first page, in the session itself.
    return Promise.resolve();
  }

  /** Claims a page for a facade: pages belong to whoever made them, so a fresh one. */
  acquire(): Promise<PageTab> {
    return this.newTab();
  }

  /** A fresh page attached through its own debugger and ready; parked until presented. */
  async newTab(): Promise<PageTab> {
    if (this.#closed) throw new Error("the browser is closed");
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        ...(this.#partition === undefined ? {} : { partition: this.#partition }),
      },
    });
    const wc = view.webContents;
    wc.session.setPermissionRequestHandler((_wc, _permission, grant) => grant(false));
    // The session's one handler is installed with the first page that uses it;
    // from then on every request this page makes answers to this driver's core.
    adjudicateSession(wc.session);
    if (this.#adjudicate !== undefined) {
      const adjudicate = this.#adjudicate;
      requestOwners.set(wc.id, adjudicate);
      wc.once("destroyed", () => {
        if (requestOwners.get(wc.id) === adjudicate) requestOwners.delete(wc.id);
      });
    }

    const tab: GuestTab = {
      targetId: `page-${wc.id}`,
      sessionId: `page-${wc.id}`,
      context: 0,
      console: [],
      dead: false,
      view,
      surface: new View(),
      presented: false,
      navId: 0,
    };
    tab.surface.addChildView(view);
    // A page cannot silently transfer its links into the user's external browser.
    wc.setWindowOpenHandler(({ url, postBody }) => {
      if (tab.presented && !postBody && /^https?:\/\//i.test(url) && url.length <= 8192) {
        tab.popup = url;
        this.#notify();
      }
      return { action: "deny" };
    });
    this.#tabs.set(tab.targetId, tab);
    const held = (wheel: boolean) =>
      tab.presented && (dispatching.get(wc) ?? 0) === 0 && this.#locked(tab.targetId, wheel);
    wc.on("before-mouse-event", (event, mouse) => {
      if (held(mouse.type === "mouseWheel")) event.preventDefault();
    });
    // A focused native page receives keyboard input instead of the renderer.
    wc.on("before-input-event", (event, input) => {
      if (held(false)) event.preventDefault();
      if (
        !tab.presented ||
        input.type !== "keyDown" ||
        input.isComposing ||
        !(input.control || input.meta) ||
        input.alt ||
        input.shift ||
        input.key.toLowerCase() !== "l"
      )
        return;
      const owner = BrowserWindow.getFocusedWindow();
      if (!owner?.contentView.children.includes(tab.surface)) return;
      event.preventDefault();
      owner.webContents.focus();
      owner.webContents.send("browser:focus-address");
    });

    wc.on("destroyed", () => {
      downloadsByPage.delete(wc);
      tab.dead = true;
      this.#holder(tab)?.contentView.removeChildView(tab.surface);
      this.#tabs.delete(tab.targetId);
      this.#maybeDropPark();
      this.#notify();
    });

    // A fresh view holds no committed page yet, so page commands would never answer.
    await wc.loadURL("about:blank").catch(() => undefined);
    if (tab.dead) throw new Error("the page is gone");
    wc.on("did-start-navigation", ({ isMainFrame }) => {
      if (!isMainFrame) return;
      tab.navId++;
      delete tab.popup;
      this.#notify();
    });
    wc.on("did-navigate-in-page", (_event, _url, mainFrame) => {
      if (mainFrame) this.#notify();
    });
    wc.on("did-navigate", () => this.#notify());
    wc.on("did-fail-load", (_event, _code, _reason, _url, mainFrame) => {
      if (mainFrame) this.#notify();
    });
    wc.on("did-stop-loading", () => this.#notify());
    wc.on("page-title-updated", () => this.#notify());

    try {
      wc.debugger.attach("1.3");
    } catch {
      // Already attached pages cannot be re-attached; they still answer commands.
    }
    wc.debugger.on("message", (_event, method, params) => this.#onMessage(tab, method, params));
    // A page not drawing on screen still answers focus and input when focus is emulated.
    await this.#command(wc, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(
      () => undefined,
    );
    await this.#command(wc, "Page.enable").catch(() => undefined);
    await this.#command(wc, "Runtime.enable").catch(() => undefined);
    await this.#command(wc, "Network.enable").catch(() => undefined);
    if (tab.dead) throw new Error("the page is gone");
    this.#installDownloads(wc);

    // Parked pages keep a real size so layout, screenshots and input all work unseen.
    parkedWindow().contentView.addChildView(tab.surface);
    tab.surface.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    view.setVisible(true);
    tab.surface.setVisible(true);
    this.#notify();
    return tab;
  }

  async closeTab(tab: PageTab): Promise<void> {
    const guest = this.#guest(tab);
    if (guest === undefined) return;
    const wc = guest.view.webContents;
    guest.dead = true;
    downloadsByPage.delete(wc);
    try {
      wc.debugger.detach();
    } catch {
      // Not attached.
    }
    const parent = this.#holder(guest);
    parent?.contentView.removeChildView(guest.surface);
    guest.surface.removeChildView(guest.view);
    this.#tabs.delete(guest.targetId);
    wc.close();
    this.#maybeDropPark();
    this.#notify();
  }

  /** Page-level commands go to that page's debugger; the rest this engine answers itself. */
  async send(
    method: string,
    params: Record<string, unknown> = {},
    tab?: PageTab,
  ): Promise<unknown> {
    if (tab !== undefined) {
      const guest = this.#guest(tab);
      if (guest === undefined || guest.view.webContents.isDestroyed()) {
        throw new Error("the page is gone");
      }
      // capturePage repaints a parked viewport, but cannot honor a document clip or scale.
      if (
        method === "Page.captureScreenshot" &&
        params.clip === undefined &&
        !params.captureBeyondViewport
      ) {
        const image = await guest.view.webContents.capturePage();
        const bytes =
          params.format === "jpeg"
            ? image.toJPEG(Math.round(Number(params.quality ?? 80)))
            : image.toPNG();
        return { data: bytes.toString("base64") };
      }
      if (method === "Page.captureScreenshot") {
        const wc = guest.view.webContents;
        // Keep the hidden compositor producing frames while Chromium renders the clip.
        let done = false;
        const wake = async () => {
          if (done || wc.isDestroyed()) return;
          await wc.capturePage({ x: 0, y: 0, width: 1, height: 1 }).catch(() => undefined);
          if (!done) setTimeout(wake, 50);
        };
        try {
          const shot = this.#command(wc, method, params);
          void wake();
          return await shot;
        } finally {
          done = true;
        }
      }
      if (method === "Page.navigateToHistoryEntry") {
        // CDP acknowledges the request before Electron has committed the new history entry.
        const wc = guest.view.webContents;
        const controller = new AbortController();
        const { signal } = controller;
        const timeout = setTimeout(() => controller.abort(), 15_000);
        const settled = Promise.race([
          once(wc, "did-navigate", { signal }),
          once(wc, "did-navigate-in-page", { signal }),
          once(wc, "did-stop-loading", { signal }),
          once(wc, "destroyed", { signal }),
        ]).catch(() => undefined);
        try {
          const result = await this.#command(wc, method, params);
          await settled;
          return result;
        } finally {
          clearTimeout(timeout);
          controller.abort();
        }
      }
      return this.#command(guest.view.webContents, method, params);
    }
    if (method === "Target.activateTarget") {
      this.#notify();
      return {};
    }
    if (method === "Target.getTargets") {
      return {
        targetInfos: [...this.#tabs.values()].map((t) => ({
          targetId: t.targetId,
          type: "page",
        })),
      };
    }
    if (method === "Target.createTarget") {
      const created = await this.newTab();
      return { targetId: created.targetId };
    }
    if (method === "Target.closeTarget") {
      const closing = this.#tabs.get(String(params.targetId ?? ""));
      if (closing !== undefined) await this.closeTab(closing);
      return { success: true };
    }
    if (method === "Browser.close") {
      this.kill();
      return {};
    }
    throw new Error(`${method} is not a page command`);
  }

  /** Runs an expression in the tab's live context, retrying once across a navigation. */
  async evaluate(tab: PageTab, expression: string): Promise<unknown> {
    for (let retry = 0; retry < 2; retry += 1) {
      const guest = this.#guest(tab);
      if (guest === undefined) return undefined;
      const result = (await this.#command(guest.view.webContents, "Runtime.evaluate", {
        expression,
        returnByValue: true,
        ...(tab.context === 0 ? {} : { contextId: tab.context }),
      }).catch((error: unknown) => ({ evaluateError: error }))) as {
        evaluateError?: unknown;
        exceptionDetails?: unknown;
        result?: { value?: unknown };
      };
      if (result.evaluateError !== undefined) {
        // The context id dies with every navigation; retry once asking for the fresh one.
        if (retry === 0 && tab.context !== 0) {
          tab.context = 0;
          continue;
        }
        return undefined;
      }
      if (result.exceptionDetails !== undefined) return undefined;
      return result.result?.value;
    }
    return undefined;
  }

  async targets(): Promise<{ targetId: string; title: string; url: string }[]> {
    return [...this.#tabs.values()]
      .filter((tab) => !tab.dead)
      .map((tab) => ({
        targetId: tab.targetId,
        title: tab.view.webContents.getTitle(),
        url: tab.view.webContents.getURL(),
      }));
  }

  tabInfo(tab: PageTab) {
    const guest = this.#guest(tab);
    if (guest === undefined || guest.dead) throw new Error("the page is gone");
    const wc = guest.view.webContents;
    const { width, height } = guest.view.getBounds();
    return {
      tabId: tab.targetId,
      navId: guest.navId,
      ...(guest.popup ? { popup: guest.popup } : {}),
      url: wc.getURL(),
      title: wc.getTitle(),
      viewport: { width, height },
      canBack: wc.navigationHistory.canGoBack(),
      canFwd: wc.navigationHistory.canGoForward(),
      loading: wc.isLoadingMainFrame(),
    };
  }

  /** Downloads land in this directory; the owning facade hears each finished file. */
  async setDownloads(dir: string): Promise<void> {
    this.#downloadsDir = dir;
  }

  downloads(): readonly { file: string; url: string; bytes: number; done: boolean }[] {
    return this.#downloads;
  }

  /** Pins one page's surface at a rect of the visible window; every other page parks. */
  present(targetId: string | undefined, rect: PaneRect | null, dark?: boolean): void {
    const window = this.#window();
    const tab = targetId === undefined ? [...this.#tabs.values()].at(-1) : this.#tabs.get(targetId);
    if (
      rect === null ||
      window === undefined ||
      window.isDestroyed() ||
      tab === undefined ||
      tab.dead
    ) {
      for (const parkedTab of this.#tabs.values()) this.#park(parkedTab);
      return;
    }
    for (const parkedTab of this.#tabs.values()) {
      if (parkedTab !== tab) this.#park(parkedTab);
    }
    // Already pinned here: only the rect moves — re-parenting churns and eats input.
    if (!tab.presented || !window.contentView.children.includes(tab.surface)) {
      const holder = parked.window;
      if (
        holder !== undefined &&
        !holder.isDestroyed() &&
        holder.contentView.children.includes(tab.surface)
      ) {
        holder.contentView.removeChildView(tab.surface);
      }
      if (!window.contentView.children.includes(tab.surface)) {
        window.contentView.addChildView(tab.surface);
      }
    }
    tab.surface.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    });
    tab.view.setBounds({
      x: 0,
      y: 0,
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    });
    tab.surface.setVisible(true);
    tab.view.setVisible(true);
    tab.presented = true;
    if (dark !== undefined && tab.dark !== dark) {
      tab.dark = dark;
      void this.#command(tab.view.webContents, "Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
      }).catch(() => undefined);
    }
    // The pane answers a page's file chooser while it is the thing the person sees.
    void this.#command(tab.view.webContents, "Page.setInterceptFileChooserDialog", {
      enabled: true,
    }).catch(() => undefined);
  }

  hideAll(): void {
    for (const tab of this.#tabs.values()) this.#park(tab);
  }

  /** The page's current pixels as base64 PNG, without a screencast. */
  async capturePng(targetId: string | undefined): Promise<string | undefined> {
    const tab = targetId === undefined ? [...this.#tabs.values()].at(-1) : this.#tabs.get(targetId);
    if (tab === undefined || tab.dead) return undefined;
    const image = await tab.view.webContents.capturePage().catch(() => undefined);
    return image?.toPNG().toString("base64");
  }

  kill(): void {
    this.#closed = true;
    clearImmediate(this.#pending);
    for (const tab of [...this.#tabs.values()]) void this.closeTab(tab);
  }

  /** A page's own events: contexts, console, file-chooser asks — the same routing CDP used. */
  #onMessage(tab: GuestTab, method: string, params: unknown): void {
    const message = (params ?? {}) as Record<string, unknown>;
    if (method === "Runtime.executionContextCreated") {
      const context = (message.context ?? {}) as { id?: number; auxData?: { isDefault?: boolean } };
      if (context.auxData?.isDefault === true && typeof context.id === "number") {
        tab.context = context.id;
      }
      return;
    }
    if (method === "Runtime.executionContextDestroyed") {
      if (message.executionContextId === tab.context) tab.context = 0;
      return;
    }
    if (method === "Runtime.consoleAPICalled") {
      const text = (Array.isArray(message.args) ? message.args : [])
        .map((arg) =>
          String(
            (arg as { value?: unknown }).value ??
              (arg as { description?: string }).description ??
              "",
          ),
        )
        .join(" ");
      tab.console.push(`[${String(message.type)}] ${text}`.slice(0, 300));
    } else if (method === "Runtime.exceptionThrown") {
      const detail = message.exceptionDetails as
        | { text?: string; exception?: { description?: string } }
        | undefined;
      tab.console.push(
        `[error] ${(detail?.exception?.description ?? detail?.text ?? "").slice(0, 300)}`,
      );
    } else if (method === "Network.loadingFailed") {
      tab.console.push(`[network] ${String(message.errorText ?? "failed")}`.slice(0, 300));
    } else if (method === "Page.fileChooserOpened") {
      tab.fileWant?.(Number(message.backendNodeId ?? 0), String(message.mode ?? "selectSingle"));
    } else if (method === "Page.screencastFrame") {
      // Frames must be acked or the stream stalls; the pane gets the picture.
      tab.frame?.(String(message.data ?? ""));
      void this.#command(tab.view.webContents, "Page.screencastFrameAck", {
        sessionId: Number(message.sessionId ?? 0),
      }).catch(() => undefined);
    }
    if (tab.console.length > 50) tab.console.splice(0, tab.console.length - 50);
  }

  /** The window currently holding a tab's surface, if any. */
  #holder(tab: GuestTab): BrowserWindow | undefined {
    for (const candidate of [this.#window(), parked.window]) {
      if (
        candidate !== undefined &&
        !candidate.isDestroyed() &&
        candidate.contentView.children.includes(tab.surface)
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  /** Moves a tab's surface back into the hidden window so it keeps running unseen. */
  #park(tab: GuestTab): void {
    if (!tab.presented) return;
    const window = this.#window();
    if (
      window !== undefined &&
      !window.isDestroyed() &&
      window.contentView.children.includes(tab.surface)
    ) {
      window.contentView.removeChildView(tab.surface);
    }
    const host = parkedWindow();
    if (!host.contentView.children.includes(tab.surface)) {
      host.contentView.addChildView(tab.surface);
    }
    const bounds = tab.surface.getBounds();
    const width = Math.max(1024, bounds.width);
    const height = Math.max(768, bounds.height);
    tab.surface.setBounds({ x: 0, y: 0, width, height });
    tab.view.setBounds({ x: 0, y: 0, width, height });
    tab.view.setVisible(true);
    tab.surface.setVisible(true);
    tab.presented = false;
    void this.#command(tab.view.webContents, "Page.setInterceptFileChooserDialog", {
      enabled: false,
    }).catch(() => undefined);
  }

  /** The hidden window only exists while at least one page does. */
  #maybeDropPark(): void {
    if (
      parked.window === undefined ||
      parked.window.isDestroyed() ||
      parked.window.contentView.children.length > 0
    )
      return;
    const window = parked.window;
    parked.window = undefined;
    if (!window.isDestroyed()) window.destroy();
  }

  /** A shared Electron session dispatches by the initiating page, not the last active project. */
  #installDownloads(wc: WebContents): void {
    const ses = wc.session;
    downloadsByPage.set(wc, (item) => {
      const dir = this.#downloadsDir;
      const file = basename(item.getFilename());
      if (dir === undefined || !file || file === "." || file === "..") return false;
      item.setSavePath(join(dir, file));
      const entry = {
        file,
        url: item.getURL(),
        bytes: item.getTotalBytes(),
        done: false,
      };
      this.#downloads.push(entry);
      if (this.#downloads.length > 20) this.#downloads.splice(0, this.#downloads.length - 20);
      item.once("done", (_e, state) => {
        entry.done = state === "completed";
        entry.bytes = item.getTotalBytes();
        if (entry.done) {
          this.onDownload?.(entry.file, entry.url, entry.bytes);
          this.#notify();
        }
      });
      return true;
    });
    if (watched.has(ses)) return;
    watched.add(ses);
    ses.on("will-download", (event, item, source) => {
      if (!downloadsByPage.get(source)?.(item)) event.preventDefault();
    });
  }

  #guest(tab: PageTab): GuestTab | undefined {
    return this.#tabs.get(tab.targetId);
  }

  async #command(
    wc: WebContents,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (!wc.debugger.isAttached()) throw new Error("debugger detached");
    // A page showing a native dialog or stuck in a loop can hold a command
    // forever; a deadline keeps the tool call answerable.
    const input = method.startsWith("Input.");
    if (input) dispatching.set(wc, (dispatching.get(wc) ?? 0) + 1);
    const answer = wc.debugger.sendCommand(method, params);
    if (input) {
      const done = () => dispatching.set(wc, Math.max(0, (dispatching.get(wc) ?? 1) - 1));
      answer.then(done, done);
    }
    return Promise.race([
      answer,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${method} took too long`)), 15_000),
      ),
    ]);
  }
}

/** The partition name pages keep their storage under when asked to persist across runs. */
export const BROWSER_PARTITION = "persist:cirqua-browser";

/** A session that lives and dies with its owning conversation. */
export function memoryPartition(name: string): string {
  return `cirqua-browser-${name}`;
}
