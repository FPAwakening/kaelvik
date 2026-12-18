import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface BrowserCoreOptions {
  /** Browser executable; when absent the usual Chrome-family paths are tried. */
  executable?: string;
  /** A profile directory kept between runs so pages stay signed in; absent means a fresh guest profile each start. */
  profileDir?: string;
  /**
   * The allowlist proxy pages are routed through, resolved once at launch;
   * `undefined` means destinations are open and pages connect directly.
   * Loopback targets bypass the proxy in the browser itself, so local
   * development servers stay reachable. A rejection fails the launch closed:
   * a restricted network must not be browsed around.
   */
  proxy?: () => Promise<string | undefined>;
  /** Told once when the named profile could not be opened and a temporary one took over. */
  warn?: (message: string) => void;
}

/** An address on this machine is always reachable; anything else must pass policy. */
export const localHost = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host === "::1" ||
  host === "[::1]" ||
  /^127(?:\.\d+){3}$/.test(host) ||
  host === "0.0.0.0";

/** The usual places a Chrome-family browser lives, per platform. */
function candidates(): string[] {
  if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ];
    return roots.flatMap((root) =>
      root === undefined
        ? []
        : [
            join(root, "Microsoft/Edge/Application/msedge.exe"),
            join(root, "Google/Chrome/Application/chrome.exe"),
            join(root, "Chromium/Application/chrome.exe"),
          ],
    );
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** Opens a debugging socket and waits for it. */
function connect(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error("could not reach the browser")), {
      once: true,
    });
  });
}

/** One of the browser's tabs, owned by the Browser facade that claimed or opened it. */
export interface PageTab {
  targetId: string;
  sessionId: string;
  /** The tab's current execution context; it is replaced on every navigation. */
  context: number;
  /** Console noise collected since the tab's last navigation. */
  console: string[];
  /** The target went away: the page closed itself or another client closed it. */
  dead: boolean;
  /** The owning facade's viewport was already applied to this tab. */
  viewported?: boolean;
  /** The pane's screencast consumer, while Page.startScreencast is streaming this tab. */
  frame?: ((data: string) => void) | undefined;
  /** The pane's dark-mode ask last applied through Emulation.setEmulatedMedia. */
  dark?: boolean | undefined;
  /** The pane's file-chooser sink, while interception is on for this tab. */
  fileWant?: ((backendNodeId: number, mode: string) => void) | undefined;
  /** The pane-applied page scale, so repeated zoom steps multiply the last one. */
  zoom?: number;
}

/** The engine under a Browser: a spawned Chrome over CDP, or pages a host embeds in its own window. */
export interface BrowserDriver {
  readonly up: boolean;
  readonly available: boolean;
  /** Native chrome can read the top-level location without consulting a page's scripts. */
  tabInfo?(tab: PageTab): Omit<PaneFacts, "downloads" | "zoom">;
  /** Set by the facade that owns the downloads directory now: audits finished files. */
  onDownload: ((file: string, url: string, bytes: number) => void) | undefined;
  ensure(): Promise<unknown>;
  acquire(): Promise<PageTab>;
  newTab(): Promise<PageTab>;
  closeTab(tab: PageTab): Promise<void>;
  send(method: string, params?: Record<string, unknown>, tab?: PageTab): Promise<unknown>;
  evaluate(tab: PageTab, expression: string): Promise<unknown>;
  targets(): Promise<{ targetId: string; title: string; url: string }[]>;
  setDownloads(dir: string): Promise<void>;
  /** Completed downloads this run, newest last (≤20). */
  downloads(): readonly { file: string; url: string; bytes: number; done: boolean }[];
  kill(): void;
  /** An embedded driver pins a tab's view at a rect in the window; null hides it. */
  present?(targetId: string | undefined, rect: PaneRect | null, dark?: boolean): void;
  /** An embedded driver parks every presented view off the visible window. */
  hideAll?(): void;
  /** An embedded driver grabs the tab's current picture without a screencast. */
  capturePng?(targetId: string | undefined): Promise<string | undefined>;
}

/** A rect in window DIP the pane asks the driver to fill with a page. */
export interface PaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the preview pane's chrome knows about one tab. */
export interface PaneFacts {
  tabId: string;
  navId?: number;
  loading?: boolean;
  popup?: string;
  url?: string;
  title?: string;
  viewport: { width: number; height: number };
  canBack: boolean;
  canFwd: boolean;
  downloads: { file: string; url: string; bytes: number }[];
  /** The pane-applied page zoom; 1 when untouched. */
  zoom: number;
}

/**
 * One headless browser process and its debugging socket. When it owns a stable
 * profile it is shared between conversations, each holding its own tabs on it;
 * pages stay signed in across runs. Started on first use.
 */
export class BrowserCore {
  readonly #options: BrowserCoreOptions;
  #child: ChildProcess | undefined;
  /** The browser-level connection; page commands go to it with a session id. */
  #socket: WebSocket | undefined;
  /** Every tab attached on this socket, by target id and by session id. */
  #tabs = new Map<string, PageTab>();
  #sessions = new Map<string, PageTab>();
  #next = 1;
  #pending = new Map<number, Pending>();
  #ready: Promise<void> | undefined;
  /** The profile in use: the caller's stable one, or a temporary one removed on close. */
  #dir = "";
  #persistent = false;
  #tried = false;
  #executable: string | undefined;
  /** Tab claims run one at a time so two callers never take the same page. */
  #claimTail: Promise<unknown> = Promise.resolve();
  /** Recent downloads, newest last; each facade audits completions through `onDownload`. */
  readonly #downloads: { guid: string; file: string; url: string; bytes: number; done: boolean }[] =
    [];
  /** Set by the facade that owns the downloads directory now: audits finished files. */
  onDownload: ((file: string, url: string, bytes: number) => void) | undefined;
  #onExit = () => this.kill();

  constructor(options: BrowserCoreOptions = {}) {
    this.#options = options;
    process.once("exit", this.#onExit);
  }

  /** Whether a browser can be found. Checked once; the finding is kept. */
  get available(): boolean {
    if (this.#executable !== undefined) return true;
    if (this.#tried) return false;
    this.#tried = true;
    // An executable the caller named is used or nothing is; the usual paths are the fallback only.
    this.#executable =
      this.#options.executable !== undefined
        ? existsSync(this.#options.executable)
          ? this.#options.executable
          : undefined
        : candidates().find((path) => existsSync(path));
    return this.#executable !== undefined;
  }

  /** Whether the debugging connection is up. */
  get up(): boolean {
    return this.#socket !== undefined;
  }

  #executablePath(): string {
    return this.#executable ?? "";
  }

  /** Starts the browser and connects the debugging socket. */
  ensure(): Promise<void> {
    this.#ready ??= (async () => {
      try {
        if (!this.available) throw new Error("no Chrome-family browser found on this machine");
        const named = this.#options.profileDir;
        if (named !== undefined) {
          mkdirSync(named, { recursive: true });
          try {
            await this.#launch(named);
            return;
          } catch (error) {
            // The profile is held by another run or damaged; a temporary one still answers.
            this.#options.warn?.(
              `the agent browser's profile could not be opened (${(error as Error).message}); using a temporary one for this run`,
            );
          }
        }
        await this.#launch(mkdtempSync(join(tmpdir(), "kaelvik-browser-")));
      } catch (error) {
        // A failed start frees the next call to try again.
        this.#ready = undefined;
        throw error;
      }
    })();
    return this.#ready;
  }

  /** Launches on `dir` — a throwaway or a kept profile — and opens the socket. */
  async #launch(dir: string): Promise<void> {
    this.#dir = dir;
    this.#persistent = this.#options.profileDir === dir;
    const portFile = join(dir, "DevToolsActivePort");
    // A leftover file would read as a debugging port that is long dead.
    rmSync(portFile, { force: true });
    // The allowlist proxy a restricted network routes pages through. Loopback
    // targets bypass it implicitly in the browser, so development servers stay
    // direct; a rejection from the provider aborts the launch instead of
    // opening a direct route around policy.
    const proxy = (await this.#options.proxy?.())?.trim();
    this.#child = spawn(
      this.#executablePath(),
      [
        "--headless=new",
        // Not --guest: guest mode forbids Target.createTarget on some builds, and a
        // temporary profile directory deleted on close is as throwaway anyway. Sync is
        // off so no sign-in prompt can steal the first page.
        "--disable-sync",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        ...(proxy === undefined || proxy === "" ? [] : [`--proxy-server=http://${proxy}`]),
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-component-update",
        // Scrollbars would change with the platform and make captures differ for nothing.
        "--hide-scrollbars",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    this.#child.unref();
    this.#child.once("exit", () => {
      // Only the launcher exited, as it does: the real browser answers on
      // the debugging socket until it is closed or goes away.
      this.#child = undefined;
    });
    // DevToolsActivePort appears in the profile once the debugging port is
    // up. The program spawned is only a launcher: it hands over to the real
    // browser and exits, which is not a failure.
    let port = 0;
    for (let waited = 0; waited < 300 && port === 0; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
      } catch {
        // Not up yet.
      }
    }
    if (port === 0) {
      this.#child?.kill();
      this.#child = undefined;
      throw new Error("the browser did not open a debugging port in 30 seconds");
    }
    // The browser-level connection. Page commands go to it tagged with a
    // session id, so the page being replaced (a target swap on navigation,
    // which Edge does even in a guest session) does not orphan us.
    const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
      webSocketDebuggerUrl?: string;
    };
    if (version.webSocketDebuggerUrl === undefined) {
      throw new Error("the browser offered no debugging connection");
    }
    const socket = await connect(version.webSocketDebuggerUrl);
    socket.addEventListener("message", (event) => this.#message(String(event.data)));
    socket.addEventListener("close", () => {
      this.#socket = undefined;
      this.#ready = undefined;
      // Sessions die with the socket; each facade learns its tabs are gone.
      for (const tab of this.#tabs.values()) tab.dead = true;
      this.#tabs.clear();
      this.#sessions.clear();
    });
    this.#socket = socket;
    // targetDestroyed reaches this socket only while targets are discovered.
    await this.send("Target.setDiscoverTargets", { discover: true });
  }

  #message(raw: string): void {
    if (process.env.KAELVIK_BROWSER_DEBUG === "1")
      process.stderr.write(`EVT ${raw.slice(0, 160)}
`);
    const data = JSON.parse(raw) as {
      id?: number;
      sessionId?: string;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    if (data.id !== undefined) {
      const waiter = this.#pending.get(data.id);
      this.#pending.delete(data.id);
      if (data.error !== undefined)
        waiter?.reject(new Error(data.error.message ?? "browser error"));
      else waiter?.resolve(data.result);
      return;
    }
    const params = data.params ?? {};
    // Browser-level events carry no session id and belong to no tab.
    if (data.method === "Browser.downloadWillBegin") {
      this.#downloads.push({
        guid: String(params.guid ?? ""),
        file: String(params.suggestedFilename ?? ""),
        url: String(params.url ?? ""),
        bytes: 0,
        done: false,
      });
      if (this.#downloads.length > 20) this.#downloads.splice(0, this.#downloads.length - 20);
      return;
    }
    if (data.method === "Browser.downloadProgress") {
      const found = this.#downloads.find((d) => d.guid === String(params.guid ?? ""));
      if (found !== undefined) {
        found.bytes = Number(params.receivedBytes ?? 0);
        if (params.state === "completed") {
          found.done = true;
          this.onDownload?.(found.file, found.url, found.bytes);
        } else if (params.state === "canceled") {
          this.#downloads.splice(this.#downloads.indexOf(found), 1);
        }
      }
      return;
    }
    if (data.method === "Target.targetDestroyed") {
      const tab = this.#tabs.get(String(params.targetId ?? ""));
      if (tab !== undefined) {
        tab.dead = true;
        this.#tabs.delete(tab.targetId);
        this.#sessions.delete(tab.sessionId);
      }
      return;
    }
    // Events of other targets (other facades' tabs, extension pages) arrive on
    // this socket too; only an attached one may move its tracked context.
    const tab = data.sessionId === undefined ? undefined : this.#sessions.get(data.sessionId);
    if (tab === undefined) return;
    if (data.method === "Runtime.executionContextCreated") {
      const context = params.context as { id?: number; auxData?: { isDefault?: boolean } };
      if (context.auxData?.isDefault === true && typeof context.id === "number") {
        tab.context = context.id;
      }
    } else if (data.method === "Runtime.executionContextDestroyed") {
      if (params.executionContextId === tab.context) tab.context = 0;
    } else if (data.method === "Runtime.consoleAPICalled") {
      const text = (Array.isArray(params.args) ? params.args : [])
        .map((arg) =>
          String(
            (arg as { value?: unknown }).value ??
              (arg as { description?: string }).description ??
              "",
          ),
        )
        .join(" ");
      tab.console.push(`[${String(params.type)}] ${text}`.slice(0, 300));
    } else if (data.method === "Runtime.exceptionThrown") {
      const detail = params.exceptionDetails as
        | { text?: string; exception?: { description?: string } }
        | undefined;
      tab.console.push(
        `[error] ${(detail?.exception?.description ?? detail?.text ?? "").slice(0, 300)}`,
      );
    } else if (data.method === "Network.loadingFailed") {
      tab.console.push(`[network] ${String(params.errorText ?? "failed")}`.slice(0, 300));
    } else if (data.method === "Page.fileChooserOpened") {
      tab.fileWant?.(Number(params.backendNodeId ?? 0), String(params.mode ?? "selectSingle"));
    } else if (data.method === "Page.screencastFrame") {
      // Frames must be acked or the stream stalls; the pane gets the picture.
      tab.frame?.(String(params.data ?? ""));
      void this.send(
        "Page.screencastFrameAck",
        { sessionId: Number(params.sessionId ?? 0) },
        tab,
      ).catch(() => undefined);
      return;
    }
    if (tab.console.length > 50) tab.console.splice(0, tab.console.length - 50);
  }

  /** Sends a command; a tab's page commands go under its session id, browser-level ones under none. */
  async send(
    method: string,
    params: Record<string, unknown> = {},
    tab?: PageTab,
  ): Promise<unknown> {
    const socket = this.#socket;
    if (socket === undefined) throw new Error("the browser is not connected");
    const id = this.#next;
    this.#next += 1;
    const reply = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.#pending.delete(id)) reject(new Error(`the browser did not answer ${method}`));
      }, 30_000);
    });
    if (process.env.KAELVIK_BROWSER_DEBUG === "1") {
      process.stderr.write(
        `SEND ${method} session=${(tab?.sessionId ?? "").slice(0, 8)} ctx=${tab?.context ?? 0}
`,
      );
    }
    // Commands to a page carry its session; browser-level ones (Target.*) do not.
    const envelope =
      tab === undefined || method.startsWith("Target.") || method === "Browser.close"
        ? { id, method, params }
        : { id, method, params, sessionId: tab.sessionId };
    socket.send(JSON.stringify(envelope));
    return reply;
  }

  async evaluate(tab: PageTab, expression: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = (await this.send(
          "Runtime.evaluate",
          {
            expression,
            returnByValue: true,
            awaitPromise: true,
            // The context is replaced on every navigation; asking without it can
            // evaluate in a page that no longer exists.
            ...(tab.context === 0 ? {} : { contextId: tab.context }),
          },
          tab,
        )) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
        if (result.exceptionDetails !== undefined) {
          throw new Error(`in the page: ${result.exceptionDetails.text ?? "evaluation failed"}`);
        }
        return result.result?.value;
      } catch (error) {
        // The context we kept was replaced between hearing about it and using
        // it: forget it and ask the page's current one once.
        if (attempt === 0 && error instanceof Error && /context/i.test(error.message)) {
          tab.context = 0;
          continue;
        }
        throw error;
      }
    }
    return undefined;
  }

  /** Claims a page for a facade: a free existing one, else a new tab. */
  acquire(): Promise<PageTab> {
    const claimed = this.#claimTail.then(() => this.#claimOne());
    this.#claimTail = claimed.catch(() => undefined);
    return claimed;
  }

  async #claimOne(): Promise<PageTab> {
    await this.ensure();
    const listed = (await this.send("Target.getTargets")) as {
      targetInfos: { targetId: string; type: string }[];
    };
    // The browser opens one page of its own; a later facade creates fresh targets instead.
    const free = listed.targetInfos.find(
      (target) => target.type === "page" && !this.#tabs.has(target.targetId),
    );
    if (free !== undefined) return this.#attach(free.targetId);
    const created = (await this.send("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    return this.#attach(created.targetId);
  }

  /** A fresh tab attached and ready; the facade decides whether it becomes the active one. */
  async newTab(): Promise<PageTab> {
    await this.ensure();
    const created = (await this.send("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    return this.#attach(created.targetId);
  }

  async #attach(targetId: string): Promise<PageTab> {
    const attached = (await this.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    })) as { sessionId: string };
    const tab: PageTab = {
      targetId,
      sessionId: attached.sessionId,
      context: 0,
      console: [],
      dead: false,
    };
    this.#tabs.set(targetId, tab);
    this.#sessions.set(tab.sessionId, tab);
    await this.send("Page.enable", {}, tab);
    await this.send("Runtime.enable", {}, tab);
    await this.send("Network.enable", {}, tab);
    return tab;
  }

  /** Closes a tab; safe on one already gone. */
  async closeTab(tab: PageTab): Promise<void> {
    tab.dead = true;
    this.#tabs.delete(tab.targetId);
    this.#sessions.delete(tab.sessionId);
    await this.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => undefined);
  }

  /** The pages the browser shows, for naming tabs back to the agent. */
  async targets(): Promise<{ targetId: string; title: string; url: string }[]> {
    await this.ensure();
    const listed = (await this.send("Target.getTargets")) as {
      targetInfos: { targetId: string; type: string; title?: string; url?: string }[];
    };
    return listed.targetInfos
      .filter((target) => target.type === "page")
      .map((target) => ({
        targetId: target.targetId,
        title: target.title ?? "",
        url: target.url ?? "",
      }));
  }

  /** Completed downloads this run, newest last (≤20). */
  downloads(): readonly { file: string; url: string; bytes: number; done: boolean }[] {
    return this.#downloads;
  }

  /** Where downloads land; every later begin uses it (per `Browser.setDownloadBehavior` semantics). */
  async setDownloads(dir: string): Promise<void> {
    await this.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: dir,
      eventsEnabled: true,
    });
  }

  kill(): void {
    process.off("exit", this.#onExit);
    for (const tab of this.#tabs.values()) tab.dead = true;
    this.#tabs.clear();
    this.#sessions.clear();
    // The graceful way: ask the browser itself to shut down. The launcher we
    // spawned has long exited, so killing its handle does nothing.
    try {
      this.#socket?.send(JSON.stringify({ id: 0, method: "Browser.close" }));
    } catch {
      // Already gone; it will die with this process either way.
    }
    try {
      this.#socket?.close();
    } catch {
      // Already gone.
    }
    try {
      this.#child?.kill();
    } catch {
      // Already gone.
    }
    this.#child = undefined;
    this.#socket = undefined;
    this.#ready = undefined;
    // The profile can still be locked while the browser finishes closing; a
    // leftover temp directory is a nuisance, not a failure. A kept profile stays.
    if (!this.#persistent && this.#dir !== "") {
      try {
        rmSync(this.#dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // The temp cleaner will get it.
      }
    }
  }
}
