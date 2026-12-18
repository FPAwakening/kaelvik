import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import {
  BrowserCore,
  type BrowserDriver,
  localHost,
  type PageTab,
  type PaneFacts,
  type PaneRect,
} from "./browser-core.js";
import { keyDefinition, MODIFIERS, target } from "./browser-keys.js";
import {
  type Capture,
  type CaptureTarget,
  imageSize,
  MAX_SHOT_SIDE,
  type PageRect,
  TOOLS,
  VIEWPORT_PRESETS,
  type Viewport,
} from "./browser-tools.js";

export {
  BrowserCore,
  type BrowserCoreOptions,
  type BrowserDriver,
  type PageTab,
  type PaneFacts,
  type PaneRect,
} from "./browser-core.js";
export { jpegSize, viewportSize } from "./browser-layout.js";
export {
  type Capture,
  type CaptureTarget,
  imageSize,
  type PageRect,
  TOOLS as BROWSER_TOOLS,
  VIEWPORT_PRESETS,
  type Viewport,
} from "./browser-tools.js";

/**
 * A browser the agent can drive: a Chrome-family browser of its own, started
 * headless on a profile of its own — shared across conversations when it is
 * kept, throwaway when not — spoken to over the debugging protocol. Every page
 * it opens is checked against the same network list commands are held to, and
 * every navigation and action is audited.
 *
 * Used for the agent's own verification — "run the page, click through it,
 * read the console" — not for acting on signed-in sites.
 */

export interface BrowserOptions {
  running?: () => boolean;
  /**
   * Whether policy lets this destination be opened. Local addresses always
   * pass. `human` is true when the person, not the agent, holds the tab being
   * navigated: the policy may rule the two classes differently.
   */
  allowed: (host: string, url: string, human?: boolean) => Promise<boolean>;
  /** Records each navigation and action in the audit log. */
  record: (what: string, detail: string) => void;
  /** Browser executable; when absent the usual Chrome-family paths are tried. */
  executable?: string;
  /** The workspace `browser_upload` confines its files to; without it upload is refused. */
  root?: string;
  /** Whether each workspace path may leave the project (the core's answer for `file_read`); upload refuses without it. */
  mayRead?: (paths: readonly string[]) => Promise<Readonly<Record<string, string | true>>>;
  /** A profile directory kept between runs so pages stay signed in; absent means a fresh guest profile each start. */
  profileDir?: string;
  /** The allowlist proxy a spawned engine routes pages through; see `BrowserCoreOptions.proxy`. */
  proxy?: () => Promise<string | undefined>;
  /** A shared browser engine to attach to; a Browser given one closes only its own tabs on kill. */
  core?: BrowserDriver;
  /** Every address the browser really lands on, so the pane can offer recent pages. */
  visit?: (url: string, title: string) => void;
}

/** Largest screenshot accepted into the transcript, matching user image attachments. */
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

/** One conversation's handle on the browser: the tabs it owns and the one its tools act on. */
export class Browser {
  readonly #options: BrowserOptions;
  #core: BrowserDriver;
  /** Whether closing this handle ends the browser or only this conversation's tabs. */
  #ownsCore: boolean;
  /** Tabs this handle claimed or opened, oldest first. */
  #tabs: PageTab[] = [];
  /** The tab every action applies to. */
  #active: PageTab | undefined;
  /** Tabs the person opened in the pane that the agent has not used yet: theirs until it does. */
  readonly #personal = new WeakSet<PageTab>();
  #handoff:
    | { tab: PageTab; navId: number; url: string; claimed: boolean }
    | "stale"
    | "paused"
    | undefined;
  /** The tab the person's preview pane is streaming, if any. */
  #watching: PageTab | undefined;
  /** The tab pinned into the app's window by the pane, when the driver embeds pages. */
  #presented: PageTab | undefined;
  #startingPane: Promise<string | undefined> | undefined;
  readonly #navigation = new WeakMap<PageTab, symbol>();
  /** Whether this facade already pointed the core's download directory at its workspace. */
  #downloadsSet = false;
  /** The emulated page size, kept across a browser restart. */
  #viewport: Viewport | undefined;
  #onExit = () => this.kill();

  constructor(options: BrowserOptions) {
    this.#options = options;
    this.#core =
      options.core ??
      new BrowserCore({
        ...(options.executable === undefined ? {} : { executable: options.executable }),
        ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
        ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      });
    this.#ownsCore = options.core === undefined;
    process.once("exit", this.#onExit);
  }

  /** Whether a browser can be found. Checked once; the finding is kept. */
  get available(): boolean {
    return this.#core.available;
  }

  get paneHandoff(): "pending" | "paused" | "stale" | undefined {
    const pin = this.#handoff;
    if (typeof pin !== "object") return pin;
    if (pin.tab !== this.#active || pin.tab.dead || !this.#tabs.includes(pin.tab)) return "stale";
    if (pin.claimed) return undefined;
    const now = this.#core.tabInfo?.(pin.tab);
    return now?.navId === pin.navId && !now.loading && now.url === pin.url ? "pending" : "stale";
  }

  paneLocked(targetId: string): boolean {
    return (
      this.#active?.targetId === targetId &&
      this.#options.running?.() === true &&
      typeof this.#handoff !== "string"
    );
  }

  /**
   * Whether human input into the page itself is blocked. A tab the agent has
   * used is the agent's surface at all times — idle or running — so the
   * person's clicks and keystrokes never mix with the agent's own use of the
   * page. They pass only where the person holds the tab: one they opened that
   * the agent has not touched, any tab during a takeover, or the tab they
   * offered until the agent claims it.
   */
  paneInputBlocked(targetId: string): boolean {
    const tab = this.#tabs.find((held) => held.targetId === targetId && !held.dead);
    if (tab === undefined) return false;
    if (this.#handoff === "paused") return false;
    const pin = this.#handoff;
    if (typeof pin === "object" && pin.tab === tab && !pin.claimed) return false;
    return !this.#personal.has(tab);
  }

  /** Whether the person — not the agent — holds this tab right now: how its traffic is classified. */
  humanHolds(targetId: string): boolean {
    return (
      this.#tabs.some((tab) => tab.targetId === targetId && !tab.dead) &&
      !this.paneInputBlocked(targetId)
    );
  }

  async validatePaneHandoff(): Promise<boolean> {
    const pin = this.#handoff;
    if (typeof pin !== "object" || pin.claimed) return true;
    const allowed =
      this.paneHandoff === "pending" && (await this.#permitted(pin.url).catch(() => false));
    if (pin !== this.#handoff) return false;
    if (allowed && this.paneHandoff === "pending") return true;
    this.#handoff = "stale";
    return false;
  }

  paneTakeOver(targetId: string): boolean {
    if (this.#active?.targetId !== targetId || this.#active.dead) return false;
    this.#handoff = "paused";
    this.#options.record("browser: pane", "returned control to the user");
    return true;
  }

  finishPaneHandoff(): void {
    if (typeof this.#handoff !== "object") return;
    this.#handoff = this.paneHandoff === undefined ? undefined : "stale";
  }

  checkPaneHandoff(): void {
    const state = this.paneHandoff;
    if (state === "stale" || state === "paused") {
      this.#handoff = state;
      throw new Error("Browser paused. Ask the user to select the page again in the browser pane");
    }
  }

  /** Check before any fallback and again after asynchronous setup, just before first use. */
  async #ensure(): Promise<PageTab> {
    await this.#core.ensure();
    this.checkPaneHandoff();
    this.#tabs = this.#tabs.filter((tab) => !tab.dead);
    if (this.#active === undefined || !this.#tabs.includes(this.#active)) {
      this.#active = this.#tabs[this.#tabs.length - 1] ?? (await this.#core.acquire());
      if (!this.#tabs.includes(this.#active)) this.#tabs.push(this.#active);
    }
    if (this.#viewport !== undefined && this.#active.viewported !== true) {
      this.#active.viewported = true;
      await this.#applyViewport();
    }
    await this.#prepareDownloads();
    const pin = this.#handoff;
    if (typeof pin === "object" && !pin.claimed) {
      await this.validatePaneHandoff();
      this.checkPaneHandoff();
      if (pin !== this.#handoff) throw new Error("Browser handoff changed");
      pin.claimed = true;
    } else this.checkPaneHandoff();
    // From its first use by the agent a tab is the agent's, whoever opened it.
    this.#personal.delete(this.#active);
    return this.#active;
  }

  async #prepareDownloads(): Promise<void> {
    if (!this.#downloadsSet && this.#options.root !== undefined) {
      const dir = join(this.#options.root, ".kaelvik", "downloads");
      mkdirSync(dir, { recursive: true });
      this.#downloadsSet = true;
      this.#core.onDownload = (file, url, bytes) =>
        this.#options.record("browser: download", `${file} from ${url} (${bytes} bytes)`);
      // A browser that rejects the setting just keeps its own download directory.
      await this.#core.setDownloads(dir).catch(() => {
        this.#downloadsSet = false;
      });
    }
  }

  async #send(
    method: string,
    params: Record<string, unknown> = {},
    tab?: PageTab,
  ): Promise<unknown> {
    if (!tab) this.checkPaneHandoff();
    return this.#core.send(method, params, tab ?? this.#active);
  }

  async #evaluate(expression: string, tab?: PageTab): Promise<unknown> {
    if (!tab) this.checkPaneHandoff();
    const target = tab ?? this.#active;
    if (target === undefined) throw new Error("the agent's tab went away");
    return this.#core.evaluate(target, expression);
  }

  /** Console noise of the tab in force, collected since its last navigation. */
  get #console(): string[] {
    return this.#active?.console ?? [];
  }

  /**
   * Whether content from this address may enter the transcript. Non-web
   * addresses (about:blank, chrome-error) carry nothing foreign and pass;
   * anything else is the policy's call, exactly as at browser_open time.
   */
  async #permitted(url: string, human = false): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    return localHost(parsed.hostname) || (await this.#options.allowed(parsed.hostname, url, human));
  }

  /**
   * The refusal when the tab sits on a page the policy never allowed. Pages
   * move on their own — redirects after the first answer, clicks, the page's
   * own script — so the check made at browser_open proves nothing about where
   * the tab is now. When the address is not permitted the tab is parked on a
   * blank page and nothing it showed may be read: that is what keeps a page
   * policy never cleared out of the transcript.
   */
  async #gatekeeper(tab: PageTab, human = false): Promise<ToolOutcome | undefined> {
    const navigation = this.#navigation.get(tab);
    const where = await this.#evaluate("location.href", tab).catch(() => undefined);
    if (typeof where !== "string") {
      return { content: "The page's address could not be verified.", isError: true };
    }
    if (await this.#permitted(where, human)) return undefined;
    if (this.#navigation.get(tab) !== navigation)
      return { content: "Navigation changed.", isError: true };
    this.#options.record(`browser: ${where}`, "blocked: not a destination the policy allows");
    await this.#send("Page.navigate", { url: "about:blank" }, tab).catch(() => undefined);
    return {
      content:
        "The page moved to an address the policy does not allow, so it was replaced with a blank page and nothing from it is available. Open an allowed address instead.",
      isError: true,
      details: { navigationError: "blocked" },
    };
  }

  /** Opens an address, after the policy check; the preview pane names the tab, tools get the active one. */
  async open(url: string, view?: PageTab): Promise<ToolOutcome> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return {
        content: `"${url}" is not an address. Give a full address like http://localhost:3000.`,
        isError: true,
      };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { content: "Only http and https addresses.", isError: true };
    }
    // A slow policy check or redirect must not replace a newer address in this tab.
    const navigation = Symbol();
    if (view !== undefined) this.#navigation.set(view, navigation);
    const superseded = () => view !== undefined && this.#navigation.get(view) !== navigation;
    const cancelled = { content: "Navigation superseded.", isError: true };
    // The pane's address bar on a tab the person holds is the person's navigation, ruled as theirs.
    const human = view !== undefined && this.humanHolds(view.targetId);
    if (
      !localHost(parsed.hostname) &&
      !(await this.#options.allowed(parsed.hostname, url, human))
    ) {
      return {
        content: "Not opened: that address is not a destination the policy allows.",
        isError: true,
        details: { navigationError: "blocked" },
      };
    }
    const tab = view ?? (await this.#ensure());
    if (view && this.paneLocked(view.targetId)) return cancelled;
    if (superseded()) return cancelled;
    this.#navigation.set(tab, navigation);
    tab.console = [];
    const nav = (await this.#send("Page.navigate", { url }, tab)) as { errorText?: string };
    // A refused or unreachable address still "navigates" onto an error page; say so plainly.
    if (typeof nav.errorText === "string" && nav.errorText !== "") {
      this.#options.record(`browser: ${url}`, `failed: ${nav.errorText}`);
      return {
        content: `Could not open ${url}: ${nav.errorText}. The policy allows the address; nothing answered.`,
        isError: true,
        details: { navigationError: nav.errorText },
      };
    }
    // Wait until the page is really there: the load event of the page that was
    // open before can arrive first, so watch the address and the ready state.
    for (let waited = 0; waited < 100; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (superseded()) return cancelled;
      const where = String((await this.#evaluate("location.href", tab)) ?? "");
      const ready = String((await this.#evaluate("document.readyState", tab)) ?? "");
      if (where.startsWith(url) && ready !== "loading") break;
      if (where !== "about:blank" && !where.startsWith(url)) break; // a redirect the page chose
      if (!this.#core.up) throw new Error("the browser went away while navigating");
    }
    const title = String((await this.#evaluate("document.title", tab)) ?? "");
    const final = String((await this.#evaluate("location.href", tab)) ?? url);
    if (superseded()) return cancelled;
    if (final.startsWith("chrome-error://")) {
      this.#options.record(`browser: ${url}`, "failed: error page");
      return {
        content: `Could not open ${url}: the browser landed on an error page. The address is allowed; nothing answered.`,
        isError: true,
      };
    }
    // A redirect the policy never cleared must not stand: the first answer was
    // for the requested address, not for wherever the page chose to end up.
    const blocked = await this.#gatekeeper(tab, human && this.humanHolds(tab.targetId));
    if (blocked !== undefined) return blocked;
    if (superseded()) return cancelled;
    this.#options.record(`browser: ${url}`, final === url ? "opened" : `opened -> ${final}`);
    this.#options.visit?.(final, title);
    return { content: `Opened. Title: "${title}". Address: ${final}`, isError: false };
  }

  /** The page as text plus its interactive elements, numbered. */
  async read(): Promise<ToolOutcome> {
    const tab = await this.#ensure();
    const blocked = await this.#gatekeeper(tab);
    if (blocked !== undefined) return blocked;
    const value = await this.#evaluate(`(() => {
      document.querySelectorAll("[data-kaelvik-el]").forEach((e) => e.removeAttribute("data-kaelvik-el"));
      const els = [...document.querySelectorAll("a,button,input,select,textarea,[role=button],[role=link],[onclick]")]
        .filter((e) => e.getClientRects().length > 0);
      els.forEach((e, i) => e.setAttribute("data-kaelvik-el", String(i)));
      const pick = (e) => {
        const t = (e.innerText || e.value || e.getAttribute("aria-label") || e.placeholder || "").trim().replace(/\\s+/g, " ").slice(0, 80);
        const href = e.href ? " -> " + e.href : "";
        const type = e.type && e.type !== "submit" ? " [" + e.type + "]" : "";
        return e.tagName.toLowerCase() + (t ? " " + t : "") + href + type;
      };
      return JSON.stringify({
        title: document.title,
        url: location.href,
        text: (document.body ? document.body.innerText : "").slice(0, 5000),
        elements: els.map((e, i) => "[" + i + "] " + pick(e)),
      });
    })()`);
    const page = JSON.parse(String(value ?? "{}")) as {
      title?: string;
      url?: string;
      text?: string;
      elements?: string[];
    };
    const elements = (page.elements ?? []).join("\n");
    return {
      content: `"${page.title ?? ""}" ${page.url ?? ""}\n\n${page.text ?? ""}\n\nElements:\n${elements === "" ? "(none found)" : elements}`,
      isError: false,
    };
  }

  /** A JavaScript expression for the element a call names, or null: a number from a read, else a CSS selector. */
  static #element(target: { index?: number | undefined; selector?: string | undefined }): string {
    if (target.index !== undefined && Number.isInteger(target.index)) {
      return `document.querySelector('[data-kaelvik-el="${target.index}"]')`;
    }
    const selector = JSON.stringify(target.selector ?? "");
    return `(() => { try { return document.querySelector(${selector}); } catch { return null; } })()`;
  }

  static #named(target: { index?: number | undefined; selector?: string | undefined }): string {
    return target.index !== undefined ? `element [${target.index}]` : `"${target.selector ?? ""}"`;
  }

  static #missing(target: {
    index?: number | undefined;
    selector?: string | undefined;
  }): ToolOutcome {
    return {
      content:
        target.index !== undefined
          ? `No element numbered ${target.index}. Read the page again for current numbers.`
          : `No element matches ${JSON.stringify(target.selector ?? "")}.`,
      isError: true,
    };
  }

  /** The page's size, scroll position and device scale, in CSS pixels. */
  async #layout(): Promise<{
    scrollX: number;
    scrollY: number;
    width: number;
    height: number;
    innerWidth: number;
    innerHeight: number;
    dpr: number;
  }> {
    const raw = await this.#evaluate(`JSON.stringify({
      scrollX, scrollY, innerWidth, innerHeight, dpr: devicePixelRatio,
      width: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0, innerWidth),
      height: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, innerHeight),
    })`);
    return JSON.parse(String(raw ?? "{}"));
  }

  /** An element's rectangle in page CSS pixels, scrolled into view first; undefined when there is none. */
  async #rectOf(target: { index?: number; selector?: string }): Promise<PageRect | undefined> {
    const raw = await this.#evaluate(`(() => {
      const el = ${Browser.#element(target)};
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height });
    })()`);
    return typeof raw === "string" ? (JSON.parse(raw) as PageRect) : undefined;
  }

  /** The rectangles of every element matching each selector, in page CSS pixels. */
  async rectsOf(selectors: readonly string[]): Promise<PageRect[]> {
    if (selectors.length === 0) return [];
    await this.#ensure();
    const raw = await this.#evaluate(`JSON.stringify(${JSON.stringify(selectors)}.flatMap((s) => {
      try { return [...document.querySelectorAll(s)]; } catch { return []; }
    }).map((el) => { const r = el.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; }))`);
    return JSON.parse(String(raw ?? "[]")) as PageRect[];
  }

  /**
   * Captures the viewport, the whole page or one element. PNG for exact
   * comparison, JPEG for the model; `maxSide` scales a huge capture down.
   */
  /** Set once the browser is up with a live tab attached: only then may the person be shown what it shows. */
  get started(): boolean {
    return this.#core.up && this.#tabs.some((tab) => !tab.dead);
  }

  /** The address the agent's tab shows, while the browser runs. */
  async pageUrl(): Promise<string | undefined> {
    if (!this.started) return undefined;
    const url = await this.#evaluate("location.href").catch(() => undefined);
    return typeof url === "string" ? url : undefined;
  }

  async capture(
    target: CaptureTarget = {},
    format: "png" | "jpeg" = "png",
    maxSide = Number.POSITIVE_INFINITY,
  ): Promise<Capture | ToolOutcome> {
    const tab = await this.#ensure();
    const blocked = await this.#gatekeeper(tab);
    if (blocked !== undefined) return blocked;
    const layout = await this.#layout();
    let rect: PageRect;
    if (target.index !== undefined || (target.selector !== undefined && target.selector !== "")) {
      const found = await this.#rectOf(target);
      if (found === undefined) return Browser.#missing(target);
      if (found.width < 1 || found.height < 1) {
        return { content: `${Browser.#named(target)} has no visible size.`, isError: true };
      }
      rect = found;
    } else if (target.fullPage === true) {
      rect = { x: 0, y: 0, width: layout.width, height: layout.height };
    } else {
      rect = {
        x: layout.scrollX,
        y: layout.scrollY,
        width: layout.innerWidth,
        height: layout.innerHeight,
      };
    }
    // Whole CSS pixels, so a capture of the same thing has the same size every time.
    const clip = {
      x: Math.max(0, Math.floor(rect.x)),
      y: Math.max(0, Math.floor(rect.y)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
    const dpr = layout.dpr > 0 ? layout.dpr : 1;
    const side = Math.max(clip.width, clip.height) * dpr;
    const scale = side > maxSide ? maxSide / side : 1;
    const viewportOnly = target.fullPage !== true && target.index === undefined && !target.selector;
    // The viewport is captured as the device shows it: a phone without a mobile meta viewport
    // lays the page out wider than the screen and shows it zoomed out, which a clip would not.
    const shot = (await this.#send("Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality: 85 } : {}),
      fromSurface: true,
      ...(viewportOnly && scale === 1
        ? {}
        : { captureBeyondViewport: !viewportOnly, clip: { ...clip, scale } }),
    })) as { data?: string };
    const data = typeof shot.data === "string" ? shot.data : "";
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) {
      return { content: "The browser returned no usable screenshot.", isError: true };
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0) {
      return { content: "The browser returned an empty screenshot.", isError: true };
    }
    // The size comes from the image itself, which is what the model and a comparison see.
    const size = imageSize(bytes);
    return {
      data: bytes,
      width: size.width,
      height: size.height,
      origin: { x: clip.x, y: clip.y },
      scale: size.width > 0 ? size.width / clip.width : dpr * scale,
    };
  }

  /** A JPEG picture of the viewport, the whole page or one element, bounded before it enters the transcript. */
  async screenshot(target: CaptureTarget = {}): Promise<ToolOutcome> {
    const captured = await this.capture(target, "jpeg", MAX_SHOT_SIDE);
    if (!("data" in captured)) return captured;
    const { width, height } = captured;
    const bytes = captured.data.length;
    if (bytes > MAX_SCREENSHOT_BYTES) {
      return {
        content: `The screenshot is ${Math.ceil(bytes / 1024 / 1024)} MB, over the 5 MB limit; narrow the page or viewport first.`,
        isError: true,
      };
    }
    const what =
      target.index !== undefined || target.selector
        ? `of ${Browser.#named(target)}`
        : target.fullPage === true
          ? "of the full page"
          : "of the viewport";
    this.#options.record("browser: screenshot", `${what}, ${width}x${height}, ${bytes} bytes`);
    return {
      content: `Screenshot captured ${what} (${width} × ${height}, JPEG). The image is attached to this tool result.`,
      isError: false,
      images: [{ mediaType: "image/jpeg", data: captured.data.toString("base64") }],
      details: { screenshot: { width, height, bytes, mediaType: "image/jpeg" } },
    };
  }

  /** The viewport in force: a preset or explicit size, or the browser's own when undefined. */
  get viewport(): Viewport | undefined {
    return this.#viewport;
  }

  async #applyViewport(tab?: PageTab): Promise<void> {
    const viewport = this.#viewport;
    if (viewport === undefined) {
      await this.#send("Emulation.clearDeviceMetricsOverride", {}, tab);
      await this.#send("Emulation.setTouchEmulationEnabled", { enabled: false }, tab);
      return;
    }
    await this.#send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: viewport.mobile,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
      },
      tab,
    );
    await this.#send(
      "Emulation.setTouchEmulationEnabled",
      {
        enabled: viewport.mobile,
        ...(viewport.mobile ? { maxTouchPoints: 5 } : {}),
      },
      tab,
    );
  }

  /** Sets (or with undefined, clears) the emulated page size. */
  async setViewport(viewport: Viewport | undefined): Promise<void> {
    this.#viewport = viewport === undefined ? undefined : { ...viewport };
    await this.#ensure();
    await this.#applyViewport();
  }

  /** `browser_viewport`: a preset, or an explicit size layered over the current one. */
  async viewportTool(args: Record<string, unknown>): Promise<ToolOutcome> {
    if (args.reset === true) {
      await this.setViewport(undefined);
      this.#options.record("browser: viewport", "reset");
      const layout = await this.#layout();
      return {
        content: `Viewport reset to the browser's default (${layout.innerWidth} × ${layout.innerHeight}).`,
        isError: false,
      };
    }
    const device = typeof args.device === "string" ? args.device : undefined;
    if (device !== undefined && VIEWPORT_PRESETS[device] === undefined) {
      return {
        content: `No device preset "${device}". Presets: ${Object.keys(VIEWPORT_PRESETS).join(", ")}.`,
        isError: true,
      };
    }
    const base: Viewport =
      (device === undefined ? undefined : VIEWPORT_PRESETS[device]) ??
      this.#viewport ??
      (VIEWPORT_PRESETS.desktop as Viewport);
    const whole = (value: unknown, min: number, max: number) =>
      typeof value === "number" && Number.isFinite(value)
        ? Math.min(max, Math.max(min, Math.round(value)))
        : undefined;
    const scale =
      typeof args.device_scale_factor === "number" && Number.isFinite(args.device_scale_factor)
        ? Math.min(4, Math.max(1, args.device_scale_factor))
        : undefined;
    const viewport: Viewport = {
      width: whole(args.width, 200, 3840) ?? base.width,
      height: whole(args.height, 200, 2160) ?? base.height,
      deviceScaleFactor: scale ?? base.deviceScaleFactor,
      mobile: typeof args.mobile === "boolean" ? args.mobile : base.mobile,
    };
    if (
      device === undefined &&
      args.width === undefined &&
      args.height === undefined &&
      scale === undefined &&
      typeof args.mobile !== "boolean"
    ) {
      return {
        content: "Give a device preset, a width and height, or reset.",
        isError: true,
      };
    }
    await this.setViewport(viewport);
    const label = `${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x${viewport.mobile ? " mobile" : ""}`;
    this.#options.record("browser: viewport", device === undefined ? label : `${device} ${label}`);
    return {
      content: `Viewport set to ${viewport.width} × ${viewport.height} CSS pixels, scale ${viewport.deviceScaleFactor}${viewport.mobile ? ", mobile (touch, mobile meta viewport)" : ""}${device === undefined ? "" : ` (${device})`}. Pages already open re-lay out at the new size.`,
      isError: false,
    };
  }

  /** Scrolls to an edge, by an amount, or to an element. */
  async scroll(args: {
    to?: string;
    x?: number;
    y?: number;
    index?: number;
    selector?: string;
  }): Promise<ToolOutcome> {
    await this.#ensure();
    let what: string;
    if (args.index !== undefined || (args.selector !== undefined && args.selector !== "")) {
      const found = await this.#rectOf(args);
      if (found === undefined) return Browser.#missing(args);
      what = `to ${Browser.#named(args)}`;
    } else if (args.to === "top" || args.to === "bottom") {
      await this.#evaluate(
        args.to === "top"
          ? "window.scrollTo(0, 0)"
          : "window.scrollTo(0, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))",
      );
      what = `to the ${args.to}`;
    } else {
      const dx = Number.isFinite(args.x) ? Math.round(args.x as number) : 0;
      const dy = Number.isFinite(args.y) ? Math.round(args.y as number) : undefined;
      await this.#evaluate(
        `window.scrollBy(${dx}, ${dy === undefined ? "Math.round(innerHeight * 0.8)" : dy})`,
      );
      what = `by ${dx}, ${dy ?? "one screen"}`;
    }
    // Lazy content and scroll handlers get a moment.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const layout = await this.#layout();
    this.#options.record("browser: scroll", what);
    return {
      content: `Scrolled ${what}. Now at ${Math.round(layout.scrollX)}, ${Math.round(layout.scrollY)} of a ${layout.width} × ${layout.height} page (viewport ${layout.innerWidth} × ${layout.innerHeight}).`,
      isError: false,
    };
  }

  /** Moves the mouse over an element's centre. */
  async hover(args: { index?: number; selector?: string }): Promise<ToolOutcome> {
    await this.#ensure();
    const found = await this.#rectOf(args);
    if (found === undefined) return Browser.#missing(args);
    const layout = await this.#layout();
    await this.#send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: found.x - layout.scrollX + found.width / 2,
      y: found.y - layout.scrollY + found.height / 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    this.#options.record("browser: hover", Browser.#named(args));
    return { content: `Hovering over ${Browser.#named(args)}.`, isError: false };
  }

  /** Presses a key or a combination on one tab; returns the error text when the combo is unknown. */
  async #pressCombo(tab: PageTab, combo: string): Promise<string | undefined> {
    const parts = combo === "+" ? ["+"] : combo.split("+").filter((part) => part !== "");
    const main = parts.pop();
    const modifiers = parts.map((part) => MODIFIERS[part.toLowerCase()]);
    const definition = main === undefined ? undefined : keyDefinition(main);
    if (definition === undefined || modifiers.some((bit) => bit === undefined)) {
      return `"${combo}" is not a key this tool knows. Use names like Enter, Tab, Escape, ArrowDown, a single character, or Control+A.`;
    }
    const bits = modifiers.reduce<number>((sum, bit) => sum | (bit ?? 0), 0);
    const shifted = (bits & 8) !== 0;
    // Text is typed only for a plain or shifted key: with Control, Alt or Meta it is a shortcut.
    const text =
      (bits & ~8) === 0 && definition.text !== undefined
        ? shifted
          ? definition.text.toUpperCase()
          : definition.text
        : undefined;
    const letter = /^[a-z]$/i.test(definition.key);
    const event = {
      modifiers: bits,
      // A shortcut reports the lowercase letter (Control+A is "a"), Shift the uppercase one.
      key: !letter
        ? definition.key
        : shifted
          ? definition.key.toUpperCase()
          : (bits & ~8) !== 0
            ? definition.key.toLowerCase()
            : definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
    };
    await this.#send(
      "Input.dispatchKeyEvent",
      {
        ...event,
        type: text === undefined ? "rawKeyDown" : "keyDown",
        ...(text === undefined ? {} : { text, unmodifiedText: text }),
      },
      tab,
    );
    await this.#send("Input.dispatchKeyEvent", { ...event, type: "keyUp" }, tab);
    return undefined;
  }

  /** Presses a key or a combination, after focusing an element when one is named. */
  async key(args: { key?: string; index?: number; selector?: string }): Promise<ToolOutcome> {
    const tab = await this.#ensure();
    const combo = String(args.key ?? "").trim();
    if (args.index !== undefined || (args.selector !== undefined && args.selector !== "")) {
      const focused = await this.#evaluate(`(() => {
        const el = ${Browser.#element(args)};
        if (!el) return false;
        el.scrollIntoView({ block: "center" });
        el.focus();
        return true;
      })()`);
      if (focused !== true) return Browser.#missing(args);
    }
    const failure = await this.#pressCombo(tab, combo);
    if (failure !== undefined) return { content: failure, isError: true };
    await new Promise((resolve) => setTimeout(resolve, 200));
    this.#options.record("browser: key", combo);
    return { content: `Pressed ${combo}.`, isError: false };
  }

  /** Waits for an element's state, for text, or for a fixed time. */
  async waitFor(args: {
    selector?: string;
    text?: string;
    state?: string;
    timeout_ms?: number;
  }): Promise<ToolOutcome> {
    await this.#ensure();
    const timeout = Math.min(
      30_000,
      Math.max(0, Number.isFinite(args.timeout_ms) ? Number(args.timeout_ms) : 5000),
    );
    const selector = args.selector ?? "";
    const text = args.text ?? "";
    if (selector === "" && text === "") {
      await new Promise((resolve) => setTimeout(resolve, timeout));
      return { content: `Waited ${timeout} ms.`, isError: false };
    }
    const state =
      args.state === "attached" || args.state === "hidden" || args.state === "detached"
        ? args.state
        : "visible";
    const probe =
      selector !== ""
        ? `(() => {
        let el;
        try { el = document.querySelector(${JSON.stringify(selector)}); } catch { return "bad"; }
        const visible = !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        return ${JSON.stringify(state)} === "attached" ? !!el
          : ${JSON.stringify(state)} === "detached" ? !el
          : ${JSON.stringify(state)} === "hidden" ? !visible
          : visible;
      })()`
        : `!!document.body && document.body.innerText.includes(${JSON.stringify(text)})`;
    const what = selector !== "" ? `"${selector}" ${state}` : `text ${JSON.stringify(text)}`;
    const started = Date.now();
    for (;;) {
      const seen = await this.#evaluate(probe).catch(() => false);
      if (seen === "bad") {
        return { content: `"${selector}" is not a valid CSS selector.`, isError: true };
      }
      if (seen === true) {
        this.#options.record("browser: wait", `${what} after ${Date.now() - started} ms`);
        return { content: `Ready: ${what} after ${Date.now() - started} ms.`, isError: false };
      }
      if (Date.now() - started >= timeout) {
        return { content: `Timed out after ${timeout} ms waiting for ${what}.`, isError: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * Prepares the page for a stable capture: animations, transitions and the
   * caret stopped, web fonts loaded. Used by visual checks, not by screenshots.
   */
  async settle(): Promise<void> {
    await this.#ensure();
    await this.#evaluate(`(async () => {
      if (!document.getElementById("kaelvik-settle")) {
        const style = document.createElement("style");
        style.id = "kaelvik-settle";
        style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";
        (document.head || document.documentElement).appendChild(style);
      }
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return true;
    })()`);
  }

  /** Short descriptions of the topmost element at each page point, like `button#save.primary "Save"`. */
  async elementsAt(points: readonly { x: number; y: number }[]): Promise<string[]> {
    if (points.length === 0) return [];
    await this.#ensure();
    const raw = await this.#evaluate(`(() => {
      const sx = scrollX, sy = scrollY;
      const describe = (el) => {
        if (!el) return "";
        const id = el.id ? "#" + el.id : "";
        const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "";
        const text = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("alt") || "").trim().replace(/\\s+/g, " ").slice(0, 40);
        return el.tagName.toLowerCase() + id + cls + (text ? ' "' + text + '"' : "");
      };
      const out = ${JSON.stringify(points)}.map((p) => {
        if (p.x - scrollX < 0 || p.x - scrollX >= innerWidth || p.y - scrollY < 0 || p.y - scrollY >= innerHeight) {
          window.scrollTo(Math.max(0, p.x - innerWidth / 2), Math.max(0, p.y - innerHeight / 2));
        }
        return describe(document.elementFromPoint(p.x - scrollX, p.y - scrollY));
      });
      window.scrollTo(sx, sy);
      return JSON.stringify(out);
    })()`);
    return JSON.parse(String(raw ?? "[]")) as string[];
  }

  /** Clicks the element a read numbered. */
  async click(index: number): Promise<ToolOutcome> {
    await this.#ensure();
    const found = await this.#evaluate(`(() => {
      const el = document.querySelector('[data-kaelvik-el="${index}"]');
      if (!el) return false;
      el.scrollIntoView({ block: "center" });
      el.click();
      return true;
    })()`);
    if (found !== true) {
      return {
        content: `No element numbered ${index}. Read the page again for current numbers.`,
        isError: true,
      };
    }
    // Give the page a moment to react before the next read.
    await new Promise((resolve) => setTimeout(resolve, 400));
    // A click is a navigation the page chose; where it led is the policy's call again.
    const blocked = await this.#gatekeeper(await this.#ensure());
    if (blocked !== undefined) return blocked;
    this.#options.record(`browser: click`, `element [${index}]`);
    return { content: "Clicked.", isError: false };
  }

  /** Types into the element a read numbered. */
  async type(index: number, text: string): Promise<ToolOutcome> {
    await this.#ensure();
    const found = await this.#evaluate(`(() => {
      const el = document.querySelector('[data-kaelvik-el="${index}"]');
      if (!el) return false;
      el.focus();
      // Frameworks (React and friends) wrap the element's own value property
      // with a tracker; assigning through it marks the input unchanged and the
      // field's change handler never runs. The prototype setter bypasses that
      // wrapper, so the dispatched input event reads as a real edit.
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter !== undefined) setter.call(el, ${JSON.stringify(text)});
      else el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (found !== true) {
      return {
        content: `No element numbered ${index}. Read the page again for current numbers.`,
        isError: true,
      };
    }
    this.#options.record(`browser: type`, `element [${index}]`);
    return { content: "Typed.", isError: false };
  }

  /** Console noise collected since the last navigation. */
  async console(): Promise<ToolOutcome> {
    const tab = await this.#ensure();
    const blocked = await this.#gatekeeper(tab);
    if (blocked !== undefined) return blocked;
    const lines = this.#console.splice(0);
    return { content: lines.length === 0 ? "(nothing)" : lines.join("\n"), isError: false };
  }

  /** `browser_tab_new`: a fresh tab that becomes the active one; with `url` it goes straight there. */
  async tabNew(url?: string): Promise<ToolOutcome> {
    await this.#core.ensure();
    await this.#prepareDownloads();
    this.checkPaneHandoff();
    const tab = await this.#core.newTab();
    this.#tabs.push(tab);
    this.checkPaneHandoff();
    this.#handoff = undefined;
    this.#active = tab;
    if (this.#viewport !== undefined) {
      tab.viewported = true;
      await this.#applyViewport();
    }
    if (url !== undefined) return await this.open(url);
    this.#options.record("browser: tab", "opened a new tab");
    return {
      content: `Opened a new tab (${this.#tabs.length} open); it is the one tools act on.`,
      isError: false,
    };
  }

  /** `browser_tabs`: the tabs this conversation has open, numbered, with the active one marked. */
  async tabs(): Promise<ToolOutcome> {
    await this.#core.ensure();
    this.checkPaneHandoff();
    this.#tabs = this.#tabs.filter((tab) => !tab.dead);
    const infos = await this.#core.targets();
    const lines: string[] = [];
    for (const [index, tab] of this.#tabs.entries()) {
      const info = infos.find((item) => item.targetId === tab.targetId);
      let name = "(unattached)";
      if (info !== undefined) {
        // A title is page content too: a tab that moved somewhere the policy
        // does not allow is parked blank rather than read out here.
        if (await this.#permitted(info.url)) {
          name = `"${info.title}" ${info.url}`;
        } else if (this.humanHolds(tab.targetId)) {
          // The person's own page, under the rules for theirs: left where it is, and not read out.
          name = "(the user's tab)";
        } else {
          this.#options.record(
            `browser: ${info.url}`,
            "blocked: not a destination the policy allows",
          );
          await this.#send("Page.navigate", { url: "about:blank" }, tab).catch(() => undefined);
          name = "(blocked: not a destination the policy allows)";
        }
      }
      lines.push(`[${index}] ${name}${tab === this.#active ? "  (this one)" : ""}`);
    }
    return {
      content:
        lines.length === 0
          ? "No tabs. browser_open or browser_tab_new opens one."
          : `Tabs:\n${lines.join("\n")}`,
      isError: false,
    };
  }

  /** `browser_tab_switch`: makes one of the numbered tabs the active one. */
  async tabSwitch(index: number): Promise<ToolOutcome> {
    await this.#core.ensure();
    this.checkPaneHandoff();
    this.#tabs = this.#tabs.filter((tab) => !tab.dead);
    const tab = this.#tabs[index];
    if (tab === undefined) {
      return {
        content: `No tab numbered ${index} (${this.#tabs.length} open). List them with browser_tabs.`,
        isError: true,
      };
    }
    this.#handoff = undefined;
    this.#active = tab;
    this.#personal.delete(tab);
    await this.#core
      .send("Target.activateTarget", { targetId: tab.targetId })
      .catch(() => undefined);
    const infos = await this.#core.targets();
    const info = infos.find((item) => item.targetId === tab.targetId);
    this.#options.record("browser: tab", `switched to [${index}]`);
    // A title is page content: only a page the agent's rules allow is named.
    const named = info !== undefined && (await this.#permitted(info.url));
    return {
      content: `Now on tab [${index}]${named ? ` "${info.title}" ${info.url}` : ""}.`,
      isError: false,
    };
  }

  /** `browser_tab_close`: closes one numbered tab, the active one when none is given. */
  async tabClose(index?: number): Promise<ToolOutcome> {
    await this.#core.ensure();
    this.checkPaneHandoff();
    this.#tabs = this.#tabs.filter((tab) => !tab.dead);
    const at = index ?? (this.#active === undefined ? -1 : this.#tabs.indexOf(this.#active));
    const tab = at >= 0 ? this.#tabs[at] : undefined;
    if (tab === undefined) {
      return {
        content:
          index === undefined
            ? "No tab to close."
            : `No tab numbered ${index} (${this.#tabs.length} open). List them with browser_tabs.`,
        isError: true,
      };
    }
    this.#tabs.splice(at, 1);
    if (this.#active === tab) {
      this.#handoff = undefined;
      this.#active = this.#tabs[this.#tabs.length - 1];
      this.#options.record("browser: tab", `closed [${at}], now on the previous tab`);
    } else {
      this.#options.record("browser: tab", `closed [${at}]`);
    }
    await this.#core.closeTab(tab);
    return { content: `Closed tab [${at}] (${this.#tabs.length} left open).`, isError: false };
  }

  /** An existing workspace file's real path, refusing anything that resolves outside it. */
  #confined(path: string): string {
    const root = realpathSync(this.#options.root ?? "");
    let real: string;
    try {
      real = realpathSync(resolve(root, path));
    } catch {
      throw new Error(`"${path}" does not exist.`);
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new Error(`"${path}" is not inside the workspace.`);
    }
    if (!statSync(real).isFile()) throw new Error(`"${path}" is not a file.`);
    return real;
  }

  /** `browser_upload`: workspace files into a file picker a read numbered. */
  async upload(index: number, paths: readonly string[]): Promise<ToolOutcome> {
    if (this.#options.root === undefined) {
      return { content: "browser_upload is not available here.", isError: true };
    }
    const names = paths
      .filter((path): path is string => typeof path === "string")
      .map((path) => path.trim())
      .filter((path) => path !== "");
    if (names.length === 0) return { content: "Name at least one file in paths.", isError: true };
    if (names.length > 8) return { content: "At most 8 files at once.", isError: true };
    // The page receives the file's bytes, so every path must be one the agent could
    // read itself: protected names (.env, keys) and hidden protected paths stay out.
    const mayRead = this.#options.mayRead;
    if (mayRead === undefined) {
      return {
        content: "browser_upload cannot check which files may be read here.",
        isError: true,
      };
    }
    const verdicts = await mayRead(names).catch(() => undefined);
    if (verdicts === undefined) {
      return { content: "browser_upload could not confirm the files are readable.", isError: true };
    }
    const refused = names.filter((path) => verdicts[path] !== true);
    if (refused.length > 0) {
      const detail = refused
        .map((path) => {
          const reason = verdicts[path];
          return typeof reason === "string" && reason !== "" ? `"${path}": ${reason}` : `"${path}"`;
        })
        .join("; ");
      this.#options.record("browser: upload refused", detail);
      return { content: `Refused to upload: ${detail}.`, isError: true };
    }

    let files: string[];
    try {
      files = names.map((path) => this.#confined(path));
    } catch (error) {
      return { content: (error as Error).message, isError: true };
    }
    await this.#ensure();
    const kind = await this.#evaluate(`(() => {
      const el = document.querySelector('[data-kaelvik-el="${index}"]');
      if (!el) return null;
      return el.tagName === "INPUT" && el.type === "file" ? (el.multiple ? "multi" : "single") : "other";
    })()`);
    if (kind === null) return Browser.#missing({ index });
    if (kind !== "multi" && kind !== "single") {
      return {
        content: `Element [${index}] is not a file picker (input type="file").`,
        isError: true,
      };
    }
    if (kind === "single" && files.length > 1) {
      return {
        content: `Element [${index}] takes one file; ${files.length} were named.`,
        isError: true,
      };
    }
    const doc = (await this.#send("DOM.getDocument", { depth: 0 })) as {
      root?: { nodeId?: number };
    };
    const found = (await this.#send("DOM.querySelector", {
      nodeId: doc.root?.nodeId ?? 0,
      selector: `[data-kaelvik-el="${index}"]`,
    })) as { nodeId?: number };
    if (found.nodeId === undefined || found.nodeId === 0) return Browser.#missing({ index });
    await this.#send("DOM.setFileInputFiles", { files, nodeId: found.nodeId });
    this.#options.record("browser: upload", `element [${index}]: ${names.join(", ")}`);
    return {
      content: `Set ${files.length === 1 ? "the file" : `${files.length} files`} on element [${index}]: ${names.join(", ")}.`,
      isError: false,
    };
  }

  // A pane can open pages before the conversation's first agent turn.

  /** One owned tab by its target id (or the active one), still alive. */
  #paneTab(targetId?: string): PageTab | undefined {
    const live = this.#tabs.filter((tab) => !tab.dead);
    if (targetId === undefined)
      return this.#active !== undefined && !this.#active.dead
        ? this.#active
        : live[live.length - 1];
    return live.find((tab) => tab.targetId === targetId);
  }

  #editableTab(targetId?: string): PageTab | undefined {
    const tab = this.#paneTab(targetId);
    return tab && !this.paneLocked(tab.targetId) ? tab : undefined;
  }

  /** The tabs the pane can switch between: every page this conversation holds. */
  async paneTabs(): Promise<{ id: string; title: string; url: string; active: boolean }[]> {
    if (!this.started) return [];
    const targets = await this.#core.targets().catch(() => []);
    const owned = new Set(this.#tabs.filter((tab) => !tab.dead).map((tab) => tab.targetId));
    return targets
      .filter((target) => owned.has(target.targetId))
      .map((target) => ({
        id: target.targetId,
        title: target.title,
        url: target.url,
        active: target.targetId === this.#active?.targetId,
      }));
  }

  /** The facts the pane's chrome needs about one tab: address, title, viewport, history reach. */
  async #location(tab: PageTab): Promise<Omit<PaneFacts, "downloads" | "zoom">> {
    if (this.#core.tabInfo !== undefined) return this.#core.tabInfo(tab);
    const info = (await this.#evaluate(
      "({ url: location.href, title: document.title, width: innerWidth, height: innerHeight })",
      tab,
    ).catch(() => undefined)) as
      | { url?: string; title?: string; width?: number; height?: number }
      | undefined;
    const history = (await this.#send("Page.getNavigationHistory", {}, tab).catch(
      () => undefined,
    )) as { currentIndex?: number; entries?: { id: number }[] } | undefined;
    const at = history?.currentIndex ?? 0;
    const count = history?.entries?.length ?? 0;
    return {
      tabId: tab.targetId,
      ...(info?.url === undefined ? {} : { url: info.url }),
      ...(info?.title === undefined ? {} : { title: info.title }),
      viewport: {
        width: Math.round(info?.width ?? 0),
        height: Math.round(info?.height ?? 0),
      },
      canBack: at > 0,
      canFwd: at < count - 1,
    };
  }

  async #paneFacts(tab: PageTab): Promise<PaneFacts> {
    return {
      ...(await this.#location(tab)),
      downloads: this.#core
        .downloads()
        .filter((item) => item.done)
        .map(({ file, url, bytes }) => ({ file, url, bytes })),
      zoom: tab.zoom ?? 1,
    };
  }

  /** The chrome facts alone, without capturing page content. */
  async paneInfo(targetId?: string): Promise<PaneFacts | undefined> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined) return undefined;
    return await this.#paneFacts(tab);
  }

  /** Bind the next turn only to the exact top-level page the person chose. */
  async paneBindTab(targetId: string, navId: number, stillIdle: () => boolean): Promise<boolean> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined || this.#core.tabInfo === undefined) return false;
    const before = this.#core.tabInfo(tab);
    if (
      before.navId !== navId ||
      before.loading ||
      !before.url ||
      !/^https?:\/\//i.test(before.url)
    )
      return false;
    if (!(await this.#permitted(before.url)) || tab.dead || !stillIdle()) return false;
    const current = this.#core.tabInfo(tab);
    if (current.navId !== navId || current.loading || current.url !== before.url) return false;
    this.#active = tab;
    this.#handoff = { tab, navId, url: before.url, claimed: false };
    this.#options.record("browser: pane", "selected the tab for the next turn");
    return true;
  }

  /** A live viewport picture of one tab and the facts the pane needs to draw its chrome. */
  async paneShot(targetId?: string): Promise<({ data: Buffer } & PaneFacts) | undefined> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined) return undefined;
    const shot = (await this.#send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 75, fromSurface: true },
      tab,
    ).catch(() => undefined)) as { data?: string } | undefined;
    if (shot?.data === undefined || shot.data === "") return undefined;
    return { data: Buffer.from(shot.data, "base64"), ...(await this.#paneFacts(tab)) };
  }

  /** The pane's file-chooser sink: called when the watched page clicks a file input. */
  onFileWant: ((backendNodeId: number, mode: string) => void) | undefined;

  /**
   * While the pane watches, the page renders exactly at the pane's pixel size —
   * one frame pixel for one display pixel, so nothing blurs — and its colour
   * scheme follows the app's theme. Restored on unwatch.
   */
  async paneWatchSize(width: number, height: number, scale = 1, dark?: boolean): Promise<void> {
    const tab = this.#watching;
    if (tab === undefined || tab.dead) return;
    if (!(width >= 50 && height >= 50)) return;
    await this.#send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: Math.round(width),
        height: Math.round(height),
        deviceScaleFactor: Math.min(3, Math.max(1, scale)),
        mobile: false,
        screenWidth: Math.round(width),
        screenHeight: Math.round(height),
      },
      tab,
    ).catch(() => undefined);
    if (dark !== undefined) {
      await this.#send(
        "Emulation.setEmulatedMedia",
        {
          features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
        },
        tab,
      ).catch(() => undefined);
    }
  }

  /** Streams the viewed tab's frames to the pane (~30fps JPEG); one watcher at a time. */
  async paneWatch(targetId: string | undefined, onFrame: (jpeg: Buffer) => void): Promise<boolean> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined) return false;
    await this.paneUnwatch();
    tab.frame = (data) => onFrame(Buffer.from(data, "base64"));
    tab.fileWant = (nodeId, mode) => this.onFileWant?.(nodeId, mode);
    this.#watching = tab;
    const started = await this.#send(
      "Page.startScreencast",
      { format: "jpeg", quality: 80, everyNthFrame: 2 },
      tab,
    )
      .then(() => true)
      .catch(() => false);
    if (!started) {
      tab.frame = undefined;
      tab.fileWant = undefined;
      this.#watching = undefined;
      return false;
    }
    // While someone is watching, the page's file chooser asks the pane instead of hanging.
    await this.#send("Page.setInterceptFileChooserDialog", { enabled: true }, tab).catch(
      () => undefined,
    );
    return true;
  }

  /** Stops the pane's stream, if any. */
  async paneUnwatch(): Promise<void> {
    const tab = this.#watching;
    this.#watching = undefined;
    if (tab === undefined) return;
    tab.frame = undefined;
    tab.fileWant = undefined;
    if (!tab.dead) {
      await this.#send("Page.stopScreencast", {}, tab).catch(() => undefined);
      await this.#send("Page.setInterceptFileChooserDialog", { enabled: false }, tab).catch(
        () => undefined,
      );
      // Give the tab back its own size and the default colour scheme.
      await this.#send("Emulation.setEmulatedMedia", { features: [] }, tab).catch(() => undefined);
      await this.#applyViewport(tab).catch(() => undefined);
    }
  }

  /** Answers the watched tab's intercepted file chooser; the path is the person's own pick. */
  async paneGiveFile(backendNodeId: number, path: string | undefined): Promise<string | undefined> {
    const tab = this.#presented ?? this.#watching;
    if (tab === undefined || tab.dead || this.paneLocked(tab.targetId)) return "tab unavailable";
    await this.#send(
      "DOM.setFileInputFiles",
      { files: path === undefined ? [] : [path], backendNodeId },
      tab,
    );
    this.#options.record(
      "browser: pane",
      path === undefined ? "dismissed the file chooser" : `gave the page ${path}`,
    );
    return undefined;
  }

  /** Ctrl-wheel in the pane zooms the page itself (0.25x..5x), like a real browser. */
  async paneZoom(targetId: string | undefined, dir: number): Promise<string | undefined> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return "the tab went away";
    tab.zoom = Math.min(5, Math.max(0.25, (tab.zoom ?? 1) * (dir > 0 ? 1.15 : 1 / 1.15)));
    await this.#send("Emulation.setPageScaleFactor", { pageScaleFactor: tab.zoom }, tab);
    this.#options.record("browser: pane", `zoomed to ${Math.round(tab.zoom * 100)}%`);
    return undefined;
  }

  /** Ctrl-C in the pane lifts the page's current selection; the text never touches the audit. */
  async paneCopy(targetId: string | undefined): Promise<string> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined) return "";
    const text = String(
      (await this.#evaluate("String(getSelection())", tab).catch(() => "")) ?? "",
    );
    if (text !== "") {
      this.#options.record("browser: pane", `copied ${text.length} characters`);
    }
    return text;
  }

  /** The pane pins the viewed tab's embedded page at a rect inside the window; null parks it. */
  panePresent(targetId: string | undefined, rect: PaneRect | null, dark?: boolean): void {
    const tab = this.#paneTab(targetId);
    if (tab === undefined || rect === null) {
      this.paneHide();
      return;
    }
    if (this.#presented !== undefined && this.#presented !== tab)
      this.#presented.fileWant = undefined;
    // While the tab is the thing on screen, a page's file chooser asks the pane.
    tab.fileWant = (nodeId, mode) => this.onFileWant?.(nodeId, mode);
    this.#presented = tab;
    this.#core.present?.(tab.targetId, rect, dark);
  }

  /** The pane went away: every embedded page moves back out of the visible window. */
  paneHide(): void {
    for (const tab of this.#tabs) tab.fileWant = undefined;
    this.#presented = undefined;
    this.#core.hideAll?.();
  }

  /** The viewed tab's current picture as PNG bytes; an embedded driver grabs it natively. */
  async paneCapturePng(targetId: string | undefined): Promise<string | undefined> {
    const tab = this.#paneTab(targetId);
    if (tab === undefined) return undefined;
    const embedded = await this.#core.capturePng?.(tab.targetId);
    if (embedded !== undefined) return embedded;
    const shot = (await this.#send("Page.captureScreenshot", { format: "png" }, tab).catch(
      () => undefined,
    )) as { data?: string } | undefined;
    return shot?.data;
  }

  /** The pane's own new tab: armed like the agent's and owned by this conversation. */
  async paneNewTab(): Promise<string | undefined> {
    await this.#prepareDownloads();
    const tab = await this.#core.newTab().catch(() => undefined);
    if (tab === undefined) return undefined;
    this.#tabs.push(tab);
    this.#personal.add(tab);
    if (this.#active === undefined || this.#active.dead) this.#active = tab;
    this.#options.record("browser: pane", "opened a tab");
    return tab.targetId;
  }

  /** Closes the tab the pane names; an active tab moves off it like browser_tab_close's. */
  async paneCloseTab(targetId: string): Promise<string | undefined> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return "the tab went away";
    if (this.#watching === tab) await this.paneUnwatch();
    this.#tabs.splice(this.#tabs.indexOf(tab), 1);
    if (this.#active === tab) this.#active = this.#tabs[this.#tabs.length - 1];
    this.#options.record("browser: pane", "closed a tab");
    await this.#core.closeTab(tab);
    return undefined;
  }

  /** Ctrl-F in the pane: window.find scrolls to the next match and selects it; empty clears. */
  async paneFind(targetId: string | undefined, text: string): Promise<boolean | undefined> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return undefined;
    if (text === "") {
      await this.#evaluate("getSelection().removeAllRanges(), true", tab).catch(() => undefined);
      return true;
    }
    const found =
      (await this.#evaluate(`window.find(${JSON.stringify(text)}, false, false, true)`, tab).catch(
        () => false,
      )) === true;
    this.#options.record("browser: pane", found ? "found text on the page" : "searched, no match");
    return found;
  }

  /** The pane's address bar: the same policy check and audit as the agent's own navigation. */
  async paneNavigate(targetId: string | undefined, url: string): Promise<ToolOutcome> {
    this.#tabs = this.#tabs.filter((tab) => !tab.dead);
    let tab = this.#editableTab(targetId);
    if (tab === undefined) {
      if (targetId !== undefined || this.#tabs.length > 0)
        return { content: "The tab went away.", isError: true };
      // The pane's address bar can start this browser before the agent ever did.
      // Two submissions while the first native page starts must share that page.
      this.#startingPane ??= this.paneNewTab().finally(() => {
        this.#startingPane = undefined;
      });
      const created = await this.#startingPane;
      tab = created === undefined ? undefined : this.#paneTab(created);
      if (tab === undefined) return { content: "The tab went away.", isError: true };
    }
    if (this.#viewport !== undefined && tab.viewported !== true) {
      tab.viewported = true;
      await this.#applyViewport(tab);
    }
    return await this.open(url, tab);
  }

  /** Back or forward in the viewed tab's own history. */
  async paneGo(targetId: string | undefined, back: boolean): Promise<boolean> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return false;
    const history = (await this.#send("Page.getNavigationHistory", {}, tab)) as {
      currentIndex: number;
      entries: { id: number }[];
    };
    const at = history.currentIndex + (back ? -1 : 1);
    const entry = history.entries[at];
    if (entry === undefined || this.paneLocked(tab.targetId)) return false;
    await this.#send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab);
    this.#options.record("browser: pane", back ? "back" : "forward");
    return true;
  }

  /** Reloads the viewed tab. */
  async paneReload(targetId: string | undefined): Promise<boolean> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return false;
    await this.#send("Page.reload", { ignoreCache: false }, tab);
    this.#options.record("browser: pane", "reloaded the page");
    return true;
  }

  /** Points, scrolls and types in the viewed tab; the typed text itself is never recorded. */
  async paneInput(
    targetId: string | undefined,
    input:
      | { kind: "click"; x: number; y: number; button?: "left" | "right" }
      | { kind: "down"; x: number; y: number; button?: "left" | "right" }
      | { kind: "up"; x: number; y: number; button?: "left" | "right" }
      | { kind: "drag"; x: number; y: number; toX: number; toY: number }
      | { kind: "move"; x: number; y: number }
      | { kind: "wheel"; x: number; y: number; dx: number; dy: number }
      | { kind: "key"; key: string }
      | { kind: "text"; text: string },
  ): Promise<string | undefined> {
    const tab = this.#editableTab(targetId);
    if (tab === undefined) return "the tab went away";
    // Pointing and scrolling only look; anything that acts needs the person to hold the tab.
    if (input.kind !== "move" && input.kind !== "wheel" && this.paneInputBlocked(tab.targetId))
      return "the agent holds this tab; take it over first";
    switch (input.kind) {
      case "move": {
        await this.#send(
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x: Math.round(input.x), y: Math.round(input.y) },
          tab,
        );
        return undefined;
      }
      case "down": {
        await this.#send(
          "Input.dispatchMouseEvent",
          {
            type: "mousePressed",
            x: Math.round(input.x),
            y: Math.round(input.y),
            button: input.button ?? "left",
            clickCount: 1,
          },
          tab,
        );
        return undefined;
      }
      case "up": {
        await this.#send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: Math.round(input.x),
            y: Math.round(input.y),
            button: input.button ?? "left",
            clickCount: 1,
          },
          tab,
        );
        return undefined;
      }
      case "drag": {
        const x = Math.round(input.x);
        const y = Math.round(input.y);
        const toX = Math.round(input.toX);
        const toY = Math.round(input.toY);
        await this.#send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, tab);
        await this.#send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button: "left", clickCount: 1 },
          tab,
        );
        // Moves carrying the held button are what turns a press into a native drag.
        for (let step = 1; step <= 8; step += 1) {
          await this.#send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: Math.round(x + ((toX - x) * step) / 8),
              y: Math.round(y + ((toY - y) * step) / 8),
              button: "left",
              buttons: 1,
            },
            tab,
          );
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        await this.#send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: toX, y: toY, button: "left", clickCount: 1 },
          tab,
        );
        this.#options.record("browser: pane", `dragged from ${x}, ${y} to ${toX}, ${toY}`);
        return undefined;
      }
      case "click": {
        const x = Math.round(input.x);
        const y = Math.round(input.y);
        const button = input.button ?? "left";
        await this.#send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, tab);
        await this.#send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button, clickCount: 1 },
          tab,
        );
        await this.#send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button, clickCount: 1 },
          tab,
        );
        this.#options.record(
          "browser: pane",
          `${button === "right" ? "right-" : ""}clicked at ${x}, ${y}`,
        );
        return undefined;
      }
      case "wheel": {
        const x = Math.round(input.x);
        const y = Math.round(input.y);
        await this.#send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x,
            y,
            deltaX: Math.round(input.dx),
            deltaY: Math.round(input.dy),
          },
          tab,
        );
        return undefined;
      }
      case "key": {
        const failure = await this.#pressCombo(tab, input.key);
        if (failure === undefined) this.#options.record("browser: pane", `pressed ${input.key}`);
        return failure;
      }
      case "text": {
        if (input.text === "") return undefined;
        await this.#send("Input.insertText", { text: input.text }, tab);
        this.#options.record("browser: pane", `typed ${[...input.text].length} characters`);
        return undefined;
      }
    }
  }

  kill(): void {
    process.off("exit", this.#onExit);
    if (this.#ownsCore) {
      this.#core.kill();
      return;
    }
    // A shared browser survives; only this conversation's tabs close.
    this.#watching = undefined;
    this.#presented = undefined;
    for (const tab of this.#tabs) {
      tab.dead = true;
      tab.frame = undefined;
      this.#core.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => undefined);
    }
    this.#tabs = [];
    this.#active = undefined;
  }
}

/** Adds the browser tools to a gateway. The Browser is made by the host, once, so the agent keeps its tab across calls. */
export function withBrowser(gateway: ToolGateway, browser: Browser): ToolGateway {
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const tools = await gateway.list();
      return browser.available ? [...tools, ...TOOLS] : tools;
    },
    async invoke(call: ToolCall, _signal: AbortSignal): Promise<ToolOutcome> {
      try {
        switch (call.name) {
          case "browser_open":
            return await browser.open(String(call.arguments.url ?? ""));
          case "browser_read":
            return await browser.read();
          case "browser_screenshot":
            return await browser.screenshot(target(call.arguments, true));
          case "browser_viewport":
            return await browser.viewportTool(call.arguments);
          case "browser_scroll":
            return await browser.scroll({
              ...target(call.arguments),
              ...(typeof call.arguments.to === "string" ? { to: call.arguments.to } : {}),
              ...(typeof call.arguments.x === "number" ? { x: call.arguments.x } : {}),
              ...(typeof call.arguments.y === "number" ? { y: call.arguments.y } : {}),
            });
          case "browser_hover": {
            const on = target(call.arguments);
            if (on.index === undefined && on.selector === undefined) {
              return { content: "browser_hover needs index or selector.", isError: true };
            }
            return await browser.hover(on);
          }
          case "browser_key":
            return await browser.key({
              ...target(call.arguments),
              key: String(call.arguments.key ?? ""),
            });
          case "browser_wait_for":
            return await browser.waitFor({
              ...(typeof call.arguments.selector === "string"
                ? { selector: call.arguments.selector }
                : {}),
              ...(typeof call.arguments.text === "string" ? { text: call.arguments.text } : {}),
              ...(typeof call.arguments.state === "string" ? { state: call.arguments.state } : {}),
              ...(typeof call.arguments.timeout_ms === "number"
                ? { timeout_ms: call.arguments.timeout_ms }
                : {}),
            });
          case "browser_click":
            return await browser.click(Number(call.arguments.index));
          case "browser_type":
            return await browser.type(
              Number(call.arguments.index),
              String(call.arguments.text ?? ""),
            );
          case "browser_upload":
            return await browser.upload(
              Number(call.arguments.index),
              Array.isArray(call.arguments.paths)
                ? call.arguments.paths.filter((path): path is string => typeof path === "string")
                : [],
            );
          case "browser_tab_new":
            return await browser.tabNew(
              typeof call.arguments.url === "string" ? call.arguments.url : undefined,
            );
          case "browser_tabs":
            return await browser.tabs();
          case "browser_tab_switch":
            return await browser.tabSwitch(Number(call.arguments.index));
          case "browser_tab_close":
            return await browser.tabClose(
              typeof call.arguments.index === "number" ? call.arguments.index : undefined,
            );
          case "browser_console":
            return await browser.console();
          case "browser_close":
            browser.checkPaneHandoff();
            browser.kill();
            return { content: "Closed.", isError: false };
          default:
            return gateway.invoke(call, _signal);
        }
      } catch (error) {
        return { content: `The browser failed: ${(error as Error).message}.`, isError: true };
      }
    },
  };
}
