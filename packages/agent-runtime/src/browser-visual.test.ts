import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, imageSize, withBrowser } from "./browser.js";
import { createVerifier, DEFAULT_VERIFY } from "./verify.js";
import { VisualChecker, withVisual } from "./visual.js";

/**
 * The browser's added abilities and visual regression, against the real
 * Chrome-family browser on this machine (skipped where there is none) and a
 * page this test serves, whose stylesheet the tests change.
 */
let css = "";
const BASE_CSS = `body{margin:0;font:16px sans-serif;background:#fff}
header{height:80px;background:#246;color:#fff;padding:16px}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;padding:16px}
.card{height:120px;background:#eee;border-radius:8px}
#menu{display:none;position:absolute;top:60px;left:16px;background:#fc0;padding:8px}
nav:hover #menu{display:block}
@media (max-width:800px){.cards{grid-template-columns:1fr}}
.tall{height:1800px;background:linear-gradient(#fff,#ccc)}`;
const PAGE =
  () => `<!doctype html><html><head><title>visual page</title><style>${css}</style></head><body>
<header><nav id="nav">Menu<div id="menu">Hidden menu</div></nav></header>
<section class="cards"><div class="card" id="c1"></div><div class="card" id="c2"></div><div class="card" id="c3"></div></section>
<input id="field" placeholder="type"><div id="out"></div><div id="late"></div>
<p id="clock">${Date.now()}</p>
<div class="tall"></div>
<footer id="foot">bottom</footer>
<script>
document.getElementById("field").addEventListener("keydown",(e)=>{document.getElementById("out").textContent="key:"+e.key+(e.ctrlKey?"+ctrl":"")});
setTimeout(()=>{document.getElementById("late").innerHTML='<b id="ready">ready</b>'},400);
</script></body></html>`;

let server: Server;
let url = "";
let browser: Browser;
let root = "";
const recorded: string[] = [];
const signal = new AbortController().signal;

beforeAll(async () => {
  css = BASE_CSS;
  server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(PAGE());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  browser = new Browser({
    allowed: async () => false,
    record: (what, detail) => recorded.push(`${what}: ${detail}`),
  });
  root = mkdtempSync(join(tmpdir(), "kaelvik-visual-"));
});
afterAll(async () => {
  browser?.kill();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}, 60_000);

const inner: ToolGateway = {
  list: async () => [],
  invoke: async () => ({ content: "", isError: false }),
};
const call = (
  tools: ToolGateway,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutcome> =>
  tools.invoke({ id: name, name, arguments: args as ToolCall["arguments"] }, signal);
const shotSize = (outcome: ToolOutcome) =>
  imageSize(Buffer.from(outcome.images?.[0]?.data ?? "", "base64"));

describe("browser: viewports, captures and input", () => {
  it("captures the same page at three viewports, at their real sizes", async () => {
    if (!browser.available) return;
    const tools = withBrowser(inner, browser);
    expect((await call(tools, "browser_open", { url })).isError).toBe(false);
    const sizes: Record<string, { width: number; height: number }> = {};
    for (const device of ["desktop", "tablet", "mobile"]) {
      const set = await call(tools, "browser_viewport", { device });
      expect(set.isError).toBe(false);
      const shot = await call(tools, "browser_screenshot");
      expect(shot.isError).toBe(false);
      sizes[device] = shotSize(shot);
      // What the tool reports is what the image is (not 0 × 0).
      expect(shot.content).toContain(`${sizes[device]?.width} × ${sizes[device]?.height}`);
    }
    expect(sizes.desktop).toEqual({ width: 1280, height: 800 });
    expect(sizes.tablet).toEqual({ width: 768 * 2, height: 1024 * 2 });
    expect(sizes.mobile).toEqual({ width: 390 * 3, height: 844 * 3 });
    // An explicit size and a reset.
    expect(
      (await call(tools, "browser_viewport", { width: 1000, height: 700, device_scale_factor: 1 }))
        .isError,
    ).toBe(false);
    expect(shotSize(await call(tools, "browser_screenshot"))).toEqual({ width: 1000, height: 700 });
    expect((await call(tools, "browser_viewport", { device: "nope" })).isError).toBe(true);
    expect((await call(tools, "browser_viewport", { reset: true })).content).toContain("reset");
    expect(recorded.some((line) => line.startsWith("browser: viewport: mobile 390x844"))).toBe(
      true,
    );
  }, 90_000);

  it("captures the full page and single elements", async () => {
    if (!browser.available) return;
    const tools = withBrowser(inner, browser);
    await call(tools, "browser_viewport", { device: "desktop" });
    await call(tools, "browser_open", { url });
    const full = await call(tools, "browser_screenshot", { full_page: true });
    expect(full.isError).toBe(false);
    expect(full.content).toContain("of the full page");
    const fullSize = shotSize(full);
    expect(fullSize.width).toBe(1280);
    expect(fullSize.height).toBeGreaterThan(1900);
    const card = await call(tools, "browser_screenshot", { selector: "#c2" });
    expect(card.isError).toBe(false);
    const cardSize = shotSize(card);
    expect(cardSize.height).toBe(120);
    expect(cardSize.width).toBeGreaterThan(300);
    const missing = await call(tools, "browser_screenshot", { selector: "#nothing" });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("No element matches");
  }, 60_000);

  it("scrolls, hovers, presses keys and waits", async () => {
    if (!browser.available) return;
    const tools = withBrowser(inner, browser);
    await call(tools, "browser_open", { url });
    const down = await call(tools, "browser_scroll", { to: "bottom" });
    expect(down.content).toMatch(/Now at 0, [1-9]\d+/);
    const back = await call(tools, "browser_scroll", { to: "top" });
    expect(back.content).toContain("Now at 0, 0");
    expect((await call(tools, "browser_scroll", { selector: "#foot" })).isError).toBe(false);
    expect((await call(tools, "browser_scroll", { y: -300 })).isError).toBe(false);

    await call(tools, "browser_scroll", { to: "top" });
    expect((await call(tools, "browser_read")).content).not.toContain("Hidden menu");
    expect((await call(tools, "browser_hover", { selector: "#nav" })).isError).toBe(false);
    expect((await call(tools, "browser_read")).content).toContain("Hidden menu");
    expect((await call(tools, "browser_hover", {})).isError).toBe(true);

    expect((await call(tools, "browser_key", { key: "Enter", selector: "#field" })).isError).toBe(
      false,
    );
    expect((await call(tools, "browser_read")).content).toContain("key:Enter");
    await call(tools, "browser_key", { key: "Control+A", selector: "#field" });
    expect((await call(tools, "browser_read")).content).toContain("key:a+ctrl");
    await call(tools, "browser_key", { key: "x", selector: "#field" });
    expect((await call(tools, "browser_read")).content).toContain("key:x");
    expect((await call(tools, "browser_key", { key: "Hyper+Q" })).isError).toBe(true);

    await call(tools, "browser_open", { url });
    const ready = await call(tools, "browser_wait_for", { selector: "#ready" });
    expect(ready.isError).toBe(false);
    expect((await call(tools, "browser_wait_for", { text: "ready" })).isError).toBe(false);
    const never = await call(tools, "browser_wait_for", { selector: "#never", timeout_ms: 300 });
    expect(never.isError).toBe(true);
    expect(never.content).toContain("Timed out");
    expect(
      (
        await call(tools, "browser_wait_for", {
          selector: "#ready",
          state: "detached",
          timeout_ms: 200,
        })
      ).isError,
    ).toBe(true);
    expect((await call(tools, "browser_wait_for", { selector: "[[bad" })).content).toContain(
      "not a valid",
    );
    expect(recorded.some((line) => line.startsWith("browser: hover"))).toBe(true);
    expect(recorded.some((line) => line.startsWith("browser: key: Enter"))).toBe(true);
  }, 60_000);
});

describe("visual regression", () => {
  const approvals: string[] = [];
  let answer = true;
  const checker = () =>
    new VisualChecker({
      root,
      browser,
      record: (what, detail) => recorded.push(`${what}: ${detail}`),
      approve: async (request) => {
        approvals.push(request.reason);
        return answer;
      },
    });

  it("creates baselines only when the person confirms, then passes", async () => {
    if (!browser.available) return;
    css = BASE_CSS;
    mkdirSync(join(root, ".kaelvik"), { recursive: true });
    writeFileSync(
      join(root, ".kaelvik/visual.json"),
      JSON.stringify({
        viewports: ["desktop", "tablet", "mobile"],
        checks: [{ name: "home", url, waitFor: "#ready", ignore: [{ selector: "#clock" }] }],
      }),
    );
    const tools = withVisual(inner, checker(), browser);
    expect((await tools.list()).map((tool) => tool.name)).toEqual([
      "visual_check",
      "visual_baseline",
    ]);
    const first = await call(tools, "visual_check");
    expect(first.content).toContain("no baseline yet");
    expect(existsSync(join(root, ".kaelvik/visual/home"))).toBe(false);

    answer = false;
    const refused = await call(tools, "visual_baseline", { reason: "first baselines" });
    expect(refused.isError).toBe(true);
    expect(existsSync(join(root, ".kaelvik/visual/home/desktop.png"))).toBe(false);
    expect(approvals.at(-1)).toContain("create .kaelvik/visual/home/mobile.png");

    answer = true;
    const made = await call(tools, "visual_baseline", { reason: "first baselines" });
    expect(made.isError).toBe(false);
    for (const vp of ["desktop", "tablet", "mobile"]) {
      expect(existsSync(join(root, `.kaelvik/visual/home/${vp}.png`))).toBe(true);
    }
    expect(readFileSync(join(root, ".kaelvik/visual/.results/.gitignore"), "utf8")).toBe("*\n");
    const again = await call(tools, "visual_check");
    if (!again.content.includes("✓ home @ mobile")) console.log(again.content);
    expect(again.content).toContain("✓ home @ desktop");
    expect(again.content).toContain("✓ home @ mobile");
    expect(again.images ?? []).toHaveLength(0);
  }, 120_000);

  it("reports the region a CSS change moved, through the verifier, and passes once fixed", async () => {
    if (!browser.available) return;
    const visual = checker();
    const verifier = createVerifier({
      root,
      runner: { invoke: async () => ({ content: "exit code 0\n", isError: false }) },
      settings: { ...DEFAULT_VERIFY, commands: [] },
      visual,
      files: { exists: () => false, read: () => undefined },
    });
    // The agent "edits" the stylesheet: the middle card turns red and taller.
    css = `${BASE_CSS}\n#c2{background:#d00;height:160px}`;
    const run = async (round: number, path: string) => {
      const steps = verifier.check({
        round,
        results: [
          {
            role: "tool",
            toolCallId: `e${round}`,
            toolName: "file_edit",
            content: "",
            isError: false,
            details: { review: { path } },
          },
        ],
        signal,
      });
      for (;;) {
        const next = await steps.next();
        if (next.done) return next.value;
      }
    };
    const failed = await run(1, "src/styles.css");
    expect(failed.status).toBe("checked");
    if (failed.status !== "checked") return;
    expect(failed.report.status).toBe("failed");
    const output = failed.report.commands[0]?.output ?? "";
    expect(failed.report.commands[0]?.command).toBe("visual");
    expect(output).toContain("✗ home @ desktop");
    expect(output).toMatch(/differing regions/);
    // The region found is the changed card, named by its element.
    expect(output).toContain("div#c2.card");
    expect(failed.feedback).toContain("div#c2.card");
    expect(existsSync(join(root, ".kaelvik/visual/.results/home/desktop.diff.png"))).toBe(true);

    // The diff image goes to a vision model from visual_check.
    const tools = withVisual(inner, visual, browser);
    const looked = await call(tools, "visual_check", { name: "home", viewports: ["desktop"] });
    expect(looked.images?.[0]?.mediaType).toBe("image/png");
    const diff = PNG.sync.read(Buffer.from(looked.images?.[0]?.data ?? "", "base64"));
    expect(diff.width).toBe(1280);

    // Fixed: back to the original stylesheet.
    css = BASE_CSS;
    const passed = await run(2, "src/styles.css");
    expect(passed.status).toBe("checked");
    if (passed.status !== "checked") return;
    expect(passed.report.status).toBe("passed");
  }, 180_000);

  it("refuses a baseline changed behind its back, and baselines that are links", async () => {
    if (!browser.available) return;
    const visual = checker();
    const tools = withVisual(inner, visual, browser);
    // The agent copies a capture over the baseline with a shell command.
    const path = join(root, ".kaelvik/visual/home/desktop.png");
    const original = readFileSync(path);
    writeFileSync(path, readFileSync(join(root, ".kaelvik/visual/home/tablet.png")));
    const out = await call(tools, "visual_check", { name: "home", viewports: ["desktop"] });
    expect(out.content).toContain("changed during the run without visual_baseline");
    writeFileSync(path, original);
    expect(
      (await call(tools, "visual_check", { name: "home", viewports: ["desktop"] })).content,
    ).toContain("✓");

    const outside = mkdtempSync(join(tmpdir(), "kaelvik-outside-"));
    rmSync(join(root, ".kaelvik/visual/home/mobile.png"));
    let linkedOutside = false;
    try {
      symlinkSync(join(outside, "x.png"), join(root, ".kaelvik/visual/home/mobile.png"));
      linkedOutside = true;
    } catch (error) {
      // Windows hosts without developer mode or the symlink privilege cannot
      // even make the link this branch tests.
      if (!["EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    if (linkedOutside) {
      answer = true;
      const linked = await call(tools, "visual_baseline", {
        reason: "x",
        name: "home",
        viewports: ["mobile"],
      });
      expect(linked.isError).toBe(true);
      expect(existsSync(join(outside, "x.png"))).toBe(false);
    }
    rmSync(outside, { recursive: true, force: true });
  }, 120_000);
});
