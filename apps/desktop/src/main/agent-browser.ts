import { randomUUID } from "node:crypto";
import { Browser } from "@kaelvik/agent-runtime";
import { recordVisit } from "./browser-history.js";
import type { Conversation, WindowContext } from "./context.js";
import { BROWSER_PARTITION, ElectronBrowserCore, memoryPartition } from "./electron-browser.js";

const leases = new Map<Browser, BrowserLease>();
const parked = new Set<BrowserLease>();
const IDLE_LIMIT = 3;
const IDLE_MS = 10 * 60_000;

/** A shared storage partition must not share downloads, visible surfaces or a policy owner. */
class BrowserLease {
  readonly id: string;
  readonly root: string;
  readonly project: string;
  readonly home: WindowContext;
  readonly driver: ElectronBrowserCore;
  readonly browser: Browser;
  owner: Conversation | undefined;
  expiry: NodeJS.Timeout | undefined;

  constructor(c: Conversation, persist: boolean) {
    this.owner = c;
    this.id = c.id;
    this.root = c.root;
    this.project = c.project;
    this.home = c.home;
    this.driver = new ElectronBrowserCore({
      partition: persist ? BROWSER_PARTITION : memoryPartition(randomUUID()),
      window: () => this.home.window,
      changed: () => this.notify(),
      // Scrolling only looks, so it stays possible on the agent's tab between runs.
      locked: (targetId, wheel) =>
        this.browser.paneLocked(targetId) || (!wheel && this.browser.paneInputBlocked(targetId)),
      // Pages face the same network rules as commands: every request is asked
      // of the owning core, per page rather than per session, so a core that
      // exits never strands the partition and rules never cross conversations.
      // Whose hands are on the page decides which dimension of the browser
      // network policy applies: the person's own while they hold the page,
      // the agent's otherwise.
      adjudicate: (host, url, targetId) =>
        this.owner?.core.browserNetworkAllows(host, url, this.browser.humanHolds(targetId)) ??
        Promise.resolve(false),
    });
    this.browser = new Browser({
      core: this.driver,
      running: () => this.owner?.running !== undefined,
      // The agent's own navigations are agent-driven use; the pane's address bar on a tab the person holds is theirs.
      allowed: (host, url, human) =>
        this.owner?.core.browserNetworkAllows(host, url, human === true) ?? Promise.resolve(false),
      record: (what, detail) => {
        const core =
          this.owner?.core ??
          (this.home.workspace === this.project ? this.home.gateway : undefined);
        void core?.recordFetch(what, detail).catch(() => undefined);
      },
      root: this.root,
      mayRead: (paths) => {
        const core =
          this.owner?.core ??
          (this.home.workspace === this.project ? this.home.gateway : undefined);
        if (core === undefined) return Promise.resolve({});
        return core.pathsMayRead(paths);
      },
      visit: (url, title) => recordVisit(this.project, url, title),
    });
    leases.set(this.browser, this);
  }

  notify(): void {
    const window = this.home.window;
    if (window === undefined || window.isDestroyed() || this.home.active?.browser !== this.browser)
      return;
    window.webContents.send("browser:changed", {
      sessionId: this.id,
      running: this.browser.started,
    });
  }

  close(): void {
    clearTimeout(this.expiry);
    parked.delete(this);
    leases.delete(this.browser);
    this.driver.kill();
    this.browser.kill();
    this.notify();
    if (this.owner?.browser === this.browser) delete this.owner.browser;
    this.owner = undefined;
  }
}

export function browserFor(c: Conversation, persist: boolean): Browser {
  c.browser ??= new BrowserLease(c, persist).browser;
  return c.browser;
}

/** Retain the live native pages for a short return trip, never the retired core or transcript. */
export function releaseBrowser(c: Conversation, keep: boolean): void {
  const lease = c.browser && leases.get(c.browser);
  if (lease === undefined) return;
  if (
    !keep ||
    c.session === undefined ||
    !lease.browser.started ||
    c.home.workspace !== c.project ||
    !c.home.window
  ) {
    lease.close();
    return;
  }
  lease.browser.paneHide();
  lease.browser.onFileWant = undefined;
  delete c.browser;
  lease.owner = undefined;
  lease.expiry = setTimeout(() => lease.close(), IDLE_MS).unref();
  parked.add(lease);
  if (parked.size > IDLE_LIMIT) parked.values().next().value?.close();
}

export function restoreBrowser(c: Conversation): void {
  for (const lease of parked) {
    if (lease.home !== c.home || lease.project !== c.project || lease.id !== c.id) continue;
    if (c.root !== lease.root || !lease.browser.started) {
      lease.close();
      return;
    }
    clearTimeout(lease.expiry);
    parked.delete(lease);
    lease.owner = c;
    c.browser = lease.browser;
    return;
  }
}

export function forgetBrowsers(home: WindowContext, sessionId?: string): void {
  for (const lease of parked) {
    if (lease.home === home && (sessionId === undefined || lease.id === sessionId)) lease.close();
  }
}

export function resetAgentBrowser(): void {
  for (const lease of leases.values()) lease.close();
}
