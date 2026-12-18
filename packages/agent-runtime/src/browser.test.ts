import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolGateway } from "@kaelvik/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, BrowserCore, jpegSize, viewportSize, withBrowser } from "./browser.js";

/**
 * Drives the real Chrome-family browser on this machine (Edge or Chrome is
 * present on any Windows/macOS desktop; skipped where there is none) against
 * a page this test serves locally.
 */
const PAGE = `<!doctype html><title>test page</title><body>
<h1>Hello</h1>
<a href="/next">go next</a>
<button id="b" onclick="document.getElementById('out').textContent='clicked!';console.error('button blew up')">push</button>
<input id="i" placeholder="type here" oninput="document.getElementById('out').textContent='got:'+this.value">
<div id="out"></div>
<script>console.warn("page is warm");fetch("/missing-resource").catch(()=>{});</script>
</body>`;

const FILES_PAGE = `<!doctype html><title>files</title><body>
<input id="f" type="file" multiple onchange="document.getElementById('out').textContent=[...this.files].map(f=>f.name).join(',')">
<div id="out"></div></body>`;

let server: Server;
let url = "";
let workspace = "";
let browser: Browser | undefined;
const recorded: string[] = [];

beforeAll(async () => {
  workspace = mkdtempSync(join(tmpdir(), "kaelvik-browse-root-"));
  writeFileSync(join(workspace, "upload-me.txt"), "hello");
  writeFileSync(join(workspace, ".env"), "SECRET=1");
  writeFileSync(join(tmpdir(), "kaelvik-browser-outside.txt"), "outside");
  server = createServer((request, response) => {
    if (request.url === "/missing-resource") {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader("content-type", "text/html");
    response.end(
      request.url === "/files"
        ? FILES_PAGE
        : request.url === "/next"
          ? PAGE.replace("test page", "next page")
          : PAGE,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  browser?.kill();
  // The browser holds its keep-alive connections while it finishes closing,
  // and `server.close` waits for them: on a slow or loaded host that outlasts
  // the hook timeout even though every test has already passed.
  server.closeAllConnections();
  // Teardown is bounded by how fast a real browser process dies: `kill`
  // retries the profile removal while the browser still holds it open,
  // which on a loaded host is nowhere near the default ten-second budget.
  await new Promise((resolve) => server.close(resolve));
  rmSync(workspace, { recursive: true, force: true });
  rmSync(join(tmpdir(), "kaelvik-browser-outside.txt"), { force: true });
}, 60000);

describe("Browser", () => {
  const tools: ToolGateway = {
    list: async () => [],
    invoke: async () => ({ content: "", isError: false }),
  };
  it("is available or skips", async () => {
    browser = new Browser({
      allowed: async () => false,
      record: (what, detail) => recorded.push(`${what}: ${detail}`),
      root: workspace,
      // Stand in for the core's answer: everything readable except protected names.
      mayRead: async (paths) =>
        Object.fromEntries(
          paths.map((path) => [
            path,
            path.includes("..")
              ? "outside the workspace"
              : path.split(/[/]/).some((part) => part === ".env" || part.endsWith(".pem"))
                ? "protected"
                : true,
          ]),
        ),
    });
    if (!browser.available) {
      console.log("no Chrome-family browser found; the browser tests did not run");
    }
    expect(typeof browser.available).toBe("boolean");
  });

  it("opens a local page, reads its text and elements, clicks and types", async () => {
    if (browser === undefined || !browser.available) return;
    const opened = await browser.open(url);
    expect(opened.content).toContain('Title: "test page"');
    const read = await browser.read();
    expect(read.content).toContain("Hello");
    expect(read.content).toMatch(/\[0\] a go next -> http/);
    expect(read.content).toContain("[1] button push");
    expect(read.content).toMatch(/\[2\] input.*type here/);

    expect((await browser.click(1)).isError).toBe(false);
    expect((await browser.read()).content).toContain("clicked!");
    expect((await browser.type(2, "kaelvik")).isError).toBe(false);
    expect((await browser.read()).content).toContain("got:kaelvik");

    const shot = await browser.screenshot();
    expect(shot.isError).toBe(false);
    expect(shot.images).toHaveLength(1);
    expect(shot.images?.[0]?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(shot.images?.[0]?.data ?? "", "base64").length).toBeGreaterThan(100);
    expect(shot.details?.screenshot).toMatchObject({ mediaType: "image/jpeg" });
    const size = shot.details?.screenshot as { width: number; height: number };
    expect(size.width).toBeGreaterThan(0);
    expect(size.height).toBeGreaterThan(0);
    expect(shot.content).toContain(`(${size.width} × ${size.height}, JPEG)`);

    const console_ = await browser.console();
    expect(console_.content).toContain("[warning] page is warm");
    expect(console_.content).toContain("button blew up");
    expect((await browser.console()).content).toBe("(nothing)");
    expect(recorded.some((line) => line.startsWith(`browser: ${url}`))).toBe(true);
    expect(recorded.some((line) => line.includes("click"))).toBe(true);
  }, 60_000);

  it("refuses destinations policy does not allow, and bad addresses", async () => {
    if (browser === undefined || !browser.available) return;
    const refused = await browser.open("https://example.com");
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("not a destination");
    expect((await browser.open("not a url")).isError).toBe(true);
    expect((await browser.open("file:///etc/passwd")).isError).toBe(true);
    // Nothing was opened or recorded for the refusal.
    expect(recorded.some((line) => line.includes("example.com"))).toBe(false);
  }, 30_000);

  it("drives several tabs: new, list, switch, close", async () => {
    if (browser === undefined || !browser.available) return;
    // The page the earlier tests opened is this conversation's first tab.
    const opened = await browser.tabNew(`${url}/next`);
    expect(opened.isError).toBe(false);
    expect(opened.content).toContain("next page");
    const listed = await browser.tabs();
    expect(listed.content).toContain("[0]");
    expect(listed.content).toContain("[1]");
    expect(listed.content).toContain("next page");
    expect(listed.content).toContain("(this one)");
    // Tools act on the active tab: switching back shows the first page again.
    expect((await browser.tabSwitch(0)).isError).toBe(false);
    expect((await browser.read()).content).toContain('"test page"');
    expect((await browser.tabSwitch(99)).isError).toBe(true);
    expect((await browser.tabClose(1)).isError).toBe(false);
    expect((await browser.tabs()).content).not.toContain("[1]");
    expect(recorded.some((line) => line.includes("browser: tab"))).toBe(true);
  }, 60_000);

  it("puts workspace files into a file picker, confined to the workspace", async () => {
    if (browser === undefined || !browser.available) return;
    expect((await browser.open(`${url}/files`)).isError).toBe(false);
    const read = await browser.read();
    expect(read.content).toMatch(/\[0\] input/);
    const uploaded = await browser.upload(0, ["upload-me.txt"]);
    expect(uploaded.isError).toBe(false);
    expect(uploaded.content).toContain("upload-me.txt");
    expect((await browser.read()).content).toContain("upload-me.txt");
    // Outside the workspace, missing files and non-file elements are refused.
    // A path escaping the workspace is refused before any file system lookup.
    const escaping = await browser.upload(0, ["../kaelvik-browser-outside.txt"]);
    expect(escaping.isError).toBe(true);
    expect(escaping.content).toContain("Refused to upload");
    expect((await browser.upload(0, ["missing.txt"])).content).toContain("does not exist");
    // What the core would protect never reaches the picker.
    const protectedUpload = await browser.upload(0, [".env"]);
    expect(protectedUpload.isError).toBe(true);
    expect(protectedUpload.content).toContain("Refused to upload");
    expect(recorded.some((line) => line.includes("browser: upload"))).toBe(true);
  }, 60_000);

  it("shares one browser between facades, each keeping its own tabs", async () => {
    if (browser === undefined || !browser.available) return;
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-browser-profile-"));
    const core = new BrowserCore({ profileDir: dir });
    const one = new Browser({ core, allowed: async () => true, record: () => undefined });
    const two = new Browser({ core, allowed: async () => true, record: () => undefined });
    try {
      expect((await one.open(url)).content).toContain("test page");
      expect((await two.open(`${url}/next`)).content).toContain("next page");
      // Each facade names only its own tab; the process shows both.
      expect((await one.tabs()).content).not.toContain("next page");
      expect((await core.targets()).length).toBeGreaterThanOrEqual(2);
      // Closing one facade releases its tab only; the other keeps working.
      two.kill();
      expect((await one.read()).content).toContain("Hello");
      expect((await core.targets()).length).toBe(1);
      one.kill();
    } finally {
      core.kill();
      // The browser still holds the profile while it finishes closing.
      for (let waited = 0; waited < 50; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          // Still locked; keep waiting.
        }
      }
    }
  }, 90_000);

  it("re-checks where a page really lands: redirects and self-navigation cannot smuggle a forbidden page in", async () => {
    if (browser === undefined || !browser.available) return;
    // The loopback bypass means only a non-loopback interface exercises the
    // gate; skip where the machine has none. Binding it needs no network: the
    // address is the machine's own.
    const lan = Object.values(networkInterfaces())
      .flat()
      .find(
        (address) =>
          address !== undefined &&
          (address.family === "IPv4" || String(address.family) === "4") &&
          !address.internal,
      )?.address;
    if (lan === undefined) {
      console.log("no non-loopback interface; the policy re-check test did not run");
      return;
    }
    const TARGET = `<!doctype html><title>forbidden</title><body>forbidden fruit</body>`;
    const START = `<!doctype html><title>start</title><body><a href="/target">go</a></body>`;
    const foreign = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.statusCode = 302;
        response.setHeader("location", "/target");
        response.end();
        return;
      }
      response.setHeader("content-type", "text/html");
      response.end(request.url === "/start" ? START : TARGET);
    });
    let port = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        foreign.once("error", reject);
        foreign.listen(0, lan, () => resolve());
      });
      port = (foreign.address() as { port: number }).port;
    } catch {
      console.log(
        "the non-loopback interface does not listen; the policy re-check test did not run",
      );
      return;
    }
    const lines: string[] = [];
    const gated = new Browser({
      // Only the entry addresses are cleared; where they lead is not.
      allowed: async (_host, address) =>
        address.endsWith("/start") || address.endsWith("/redirect"),
      record: (what, detail) => lines.push(`${what}: ${detail}`),
    });
    try {
      // A redirect the policy never cleared is refused at landing, not opened.
      const redirected = await gated.open(`http://${lan}:${port}/redirect`);
      expect(redirected.isError).toBe(true);
      expect(redirected.content).toContain("policy does not allow");
      expect(redirected.content).not.toContain("forbidden");
      expect(lines.some((line) => line.includes("blocked"))).toBe(true);

      // A click that navigates somewhere forbidden leaves nothing readable:
      // the next read is the refusal, never the page's content.
      const opened = await gated.open(`http://${lan}:${port}/start`);
      expect(opened.isError).toBe(false);
      expect((await gated.read()).content).toContain("[0] a go");
      const clicked = await gated.click(0);
      let read = await gated.read();
      // The refusal comes from whichever call first sees the tab on the
      // forbidden page; once the tab is parked blank, reads of it pass again.
      for (let waited = 0; waited < 25 && !clicked.isError && !read.isError; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        read = await gated.read();
      }
      expect(clicked.isError || read.isError).toBe(true);
      const flagged = clicked.isError ? clicked : read;
      expect(flagged.content).toContain("policy does not allow");
      expect(flagged.content).not.toContain("forbidden fruit");
      expect(read.content).not.toContain("forbidden fruit");
      // The tab was parked blank; nothing of the page lingers.
      expect(await gated.pageUrl()).toBe("about:blank");
    } finally {
      gated.kill();
      foreign.closeAllConnections();
      foreign.close();
    }
  }, 90_000);

  it("exposes the tools only where a browser can be found", async () => {
    const wrapped = withBrowser(
      tools,
      new Browser({ allowed: async () => true, record: () => undefined }),
    );
    const names = (await wrapped.list()).map((tool) => tool.name);
    if (browser?.available === true) {
      expect(names).toContain("browser_open");
      expect(names).toContain("browser_console");
      expect(names).toContain("browser_screenshot");
      const unknown = await wrapped.invoke(
        { id: "1", name: "file_read", arguments: {} },
        new AbortController().signal,
      );
      expect(unknown.content).toBe("");
    } else {
      expect(names).toEqual([]);
    }
    expect(
      (
        await withBrowser(
          tools,
          new Browser({
            allowed: async () => true,
            record: () => undefined,
            executable: "C:/nope/none.exe",
          }),
        ).list()
      ).length,
    ).toBe(0);
  });
});

describe("screenshot size", () => {
  // SOI, an APP0 segment, then SOF0 for 780 × 493 (as a real capture had).
  const jpeg = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xed, 0x03,
    0x0c, 0x03,
  ]);

  it("reads the pixel size from the JPEG header", () => {
    expect(jpegSize(jpeg)).toEqual({ width: 780, height: 493 });
    expect(jpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
    expect(jpegSize(jpeg.subarray(0, 12))).toBeUndefined();
  });

  it("falls back to CDP's clientWidth/clientHeight, not width/height", () => {
    expect(
      viewportSize({
        cssVisualViewport: { clientWidth: 780.4, clientHeight: 493 },
        layoutViewport: { clientWidth: 1560, clientHeight: 986 },
      }),
    ).toEqual({ width: 780, height: 493 });
    expect(viewportSize({ layoutViewport: { clientWidth: 800, clientHeight: 600 } })).toEqual({
      width: 800,
      height: 600,
    });
    expect(viewportSize({})).toEqual({ width: 0, height: 0 });
  });
});
