import { afterEach, describe, expect, it } from "vitest";
import { Browser, type BrowserDriver, type PageTab } from "./browser.js";

const open = new Set<Browser>();
afterEach(() => {
  for (const browser of open) browser.kill();
  open.clear();
});

async function fixture() {
  const pages: PageTab[] = [];
  const reads: string[] = [];
  let navId = 1;
  const make = async () => {
    const id = String(pages.length);
    const tab = { targetId: id, sessionId: id, context: 0, dead: false, console: [id] };
    pages.push(tab);
    return tab;
  };
  const url = "https://preview.example/path";
  const core: BrowserDriver = {
    up: true,
    available: true,
    ensure: async () => undefined,
    newTab: make,
    acquire: make,
    closeTab: async () => undefined,
    send: async () => ({}),
    evaluate: async (tab) => {
      reads.push(tab.targetId);
      return url;
    },
    tabInfo: (tab) => ({
      tabId: tab.targetId,
      navId,
      url,
      viewport: { width: 800, height: 600 },
      canBack: false,
      canFwd: false,
    }),
    targets: async () => [],
    onDownload: undefined,
    setDownloads: async () => undefined,
    downloads: () => [],
    kill: () => undefined,
  };
  const policy = { allowed: async () => true };
  const asked: boolean[] = [];
  const browser = new Browser({
    core,
    allowed: (_host, _url, human) => {
      asked.push(human === true);
      return policy.allowed();
    },
    record: () => undefined,
  });
  open.add(browser);
  await browser.paneNewTab();
  await browser.paneNewTab();
  const bind = () => browser.paneBindTab("1", navId, () => true);
  expect(await bind()).toBe(true);
  return {
    browser,
    bind,
    reads,
    pages,
    policy,
    asked,
    navigate: () => {
      navId++;
    },
  };
}

describe("the next-turn browser handoff", () => {
  it("refuses a same-URL navigation while rechecking policy at first use", async () => {
    const { browser, reads, navigate, bind, policy } = await fixture();
    expect(await browser.validatePaneHandoff()).toBe(true);
    policy.allowed = async () => {
      navigate();
      return true;
    };
    await expect(browser.capture()).rejects.toThrow("Browser paused");
    expect(reads).toEqual([]);
    policy.allowed = async () => true;
    expect(await bind()).toBe(true);
    expect((await browser.console()).content).toBe("1");
  });

  it("never falls through to another tab after native destruction, even after a read", async () => {
    const { browser, reads, pages } = await fixture();
    expect((await browser.console()).content).toBe("1");
    const tab = pages.at(-1);
    if (tab) tab.dead = true;
    await expect(browser.read()).rejects.toThrow("Browser paused");
    await expect(browser.tabSwitch(0)).rejects.toThrow("Browser paused");
    browser.finishPaneHandoff();
    expect(browser.paneHandoff).toBe("stale");
    expect(reads).toEqual(["1"]);
    expect((await browser.paneInfo())?.tabId).toBe("0");
  });

  it("expires unused selections, while takeover remains in force across turns", async () => {
    const { browser, bind, reads } = await fixture();
    browser.finishPaneHandoff();
    await expect(browser.console()).rejects.toThrow("Browser paused");
    expect(await bind()).toBe(true);
    expect(browser.paneTakeOver("0")).toBe(false);
    expect(browser.paneTakeOver("1")).toBe(true);
    browser.finishPaneHandoff();
    await expect(browser.tabNew()).rejects.toThrow("Browser paused");
    expect(reads).toEqual([]);
  });
});
describe("whose hands are on a tab", () => {
  it("lets the person type only where they hold the tab, idle or not", async () => {
    const { browser } = await fixture();
    // Offered to the agent and not yet claimed: still the person's, as is the other tab they opened.
    expect(browser.humanHolds("1")).toBe(true);
    expect(browser.humanHolds("0")).toBe(true);
    expect(browser.paneInputBlocked("1")).toBe(false);
    // The agent's first use makes the tab the agent's — with no run in progress at all.
    await browser.console();
    expect(browser.paneInputBlocked("1")).toBe(true);
    expect(browser.humanHolds("1")).toBe(false);
    expect(browser.humanHolds("0")).toBe(true);
    // A takeover hands every tab back; the agent's calls fail closed meanwhile.
    expect(browser.paneTakeOver("1")).toBe(true);
    expect(browser.paneInputBlocked("1")).toBe(false);
    expect(browser.humanHolds("1")).toBe(true);
    await expect(browser.console()).rejects.toThrow("Browser paused");
    // A tab that is not this conversation's is nobody's here.
    expect(browser.humanHolds("9")).toBe(false);
    expect(browser.paneInputBlocked("9")).toBe(false);
  });

  it("makes a tab the agent switches to the agent's, and names it only when allowed", async () => {
    const { browser, policy } = await fixture();
    await browser.console();
    policy.allowed = async () => false;
    const switched = await browser.tabSwitch(0);
    expect(switched.content).toBe("Now on tab [0].");
    expect(browser.humanHolds("0")).toBe(false);
    expect(browser.paneInputBlocked("0")).toBe(true);
  });

  it("asks the policy as the person for the address bar of a tab they hold", async () => {
    const { browser, policy, asked } = await fixture();
    await browser.console();
    asked.length = 0;
    policy.allowed = async () => false;
    await browser.paneNavigate("0", "https://elsewhere.example/");
    await browser.paneNavigate("1", "https://elsewhere.example/");
    expect(asked).toEqual([true, false]);
  });
});
