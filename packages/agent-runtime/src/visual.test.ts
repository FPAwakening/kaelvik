import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifier, DEFAULT_VERIFY, planVerification } from "./verify.js";
import {
  compareImages,
  formatVisualRun,
  loadVisualConfig,
  parseCheck,
  parseViewport,
  regionsOf,
} from "./visual.js";

/** A solid image with optional rectangles painted in another colour. */
function image(
  width: number,
  height: number,
  rects: { x: number; y: number; w: number; h: number; rgb: [number, number, number] }[] = [],
): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) png.data.set([255, 255, 255, 255], i * 4);
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) png.data.set([...r.rgb, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(png);
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("compareImages", () => {
  it("finds no difference between identical images", () => {
    const a = image(100, 80, [{ x: 10, y: 10, w: 20, h: 20, rgb: [0, 0, 0] }]);
    const result = compareImages(a, a);
    expect(result.diffPixels).toBe(0);
    expect(result.boxes).toEqual([]);
  });

  it("reports changed areas as separate regions, largest first", () => {
    const a = image(200, 100);
    const b = image(200, 100, [
      { x: 10, y: 10, w: 30, h: 20, rgb: [200, 0, 0] },
      { x: 150, y: 60, w: 10, h: 10, rgb: [0, 0, 200] },
    ]);
    const result = compareImages(a, b);
    expect(result.diffPixels).toBe(30 * 20 + 10 * 10);
    expect(result.boxes).toHaveLength(2);
    const [big, small] = result.boxes;
    expect(big).toMatchObject({ x: 8, y: 8, pixels: 600 });
    expect((big?.x ?? 0) + (big?.width ?? 0)).toBeGreaterThanOrEqual(40);
    expect(small?.pixels).toBe(100);
    // The diff image marks the changes in red or blue.
    const diff = PNG.sync.read(result.diff);
    const at = (20 * 200 + 20) * 4;
    expect([diff.data[at], diff.data[at + 1], diff.data[at + 2]]).not.toEqual([255, 255, 255]);
  });

  it("leaves ignored areas out", () => {
    const a = image(100, 100);
    const b = image(100, 100, [{ x: 0, y: 0, w: 50, h: 10, rgb: [0, 0, 0] }]);
    expect(
      compareImages(a, b, { ignore: [{ x: 0, y: 0, width: 50, height: 10 }] }).diffPixels,
    ).toBe(0);
    expect(
      compareImages(a, b, { ignore: [{ x: 0, y: 0, width: 25, height: 10 }] }).diffPixels,
    ).toBe(250);
  });

  it("tolerates colour differences under the threshold", () => {
    const a = image(50, 50, [{ x: 0, y: 0, w: 50, h: 50, rgb: [100, 100, 100] }]);
    const b = image(50, 50, [{ x: 0, y: 0, w: 50, h: 50, rgb: [102, 100, 100] }]);
    expect(compareImages(a, b, { threshold: 0.1 }).diffPixels).toBe(0);
    expect(compareImages(a, b, { threshold: 0 }).diffPixels).toBe(2500);
  });

  it("counts a size change as a difference rather than failing", () => {
    const a = image(100, 100);
    const b = image(100, 120);
    const result = compareImages(a, b);
    expect(result.baselineSize).toEqual({ width: 100, height: 100 });
    expect(result.height).toBe(120);
    expect(result.diffPixels).toBe(100 * 20);
    expect(result.boxes[0]).toMatchObject({ y: 96 });
  });
});

describe("regionsOf", () => {
  it("joins nearby cells and keeps distant ones apart", () => {
    const on = new Set(["5,5", "20,5", "90,90"]);
    const boxes = regionsOf((x, y) => on.has(`${x},${y}`), 100, 100, 8, 2);
    expect(boxes).toHaveLength(2);
  });
});

describe("project file", () => {
  it("reads checks with defaults, presets and explicit viewports", () => {
    const root = mkdtempSync(join(tmpdir(), "kaelvik-vcfg-"));
    dirs.push(root);
    mkdirSync(join(root, ".kaelvik"));
    writeFileSync(
      join(root, ".kaelvik/visual.json"),
      JSON.stringify({
        viewports: ["desktop", "mobile"],
        threshold: 0.2,
        server: { command: "pnpm dev", url: "http://localhost:5173" },
        checks: [
          {
            name: "home",
            url: "http://localhost:5173/",
            ignore: [".clock", { x: 0, y: 0, width: 10, height: 10 }],
          },
          {
            name: "card",
            url: "http://localhost:5173/c",
            selector: "#card",
            viewports: [{ name: "narrow", width: 320, height: 600 }],
            maxDiffRatio: 0.01,
          },
          { name: "../evil", url: "http://x/" },
          { name: "ftp", url: "ftp://x/" },
          { name: "home", url: "http://localhost:5173/again" },
        ],
      }),
    );
    const { config, problems } = loadVisualConfig(root);
    expect(problems).toHaveLength(3);
    expect(config?.server).toEqual({
      command: "pnpm dev",
      url: "http://localhost:5173",
      timeoutSeconds: 60,
    });
    expect(config?.checks.map((check) => check.name)).toEqual(["home", "card"]);
    const [home, card] = config?.checks ?? [];
    expect(home?.viewports.map((vp) => vp.name)).toEqual(["desktop", "mobile"]);
    expect(home?.threshold).toBe(0.2);
    expect(home?.ignore).toEqual([{ selector: ".clock" }, { x: 0, y: 0, width: 10, height: 10 }]);
    expect(card?.viewports).toEqual([
      { name: "narrow", width: 320, height: 600, deviceScaleFactor: 1, mobile: false },
    ]);
    expect(card?.maxDiffRatio).toBe(0.01);
    expect(config?.verify).toBe(true);
  });

  it("says nothing when absent and complains when broken", () => {
    const root = mkdtempSync(join(tmpdir(), "kaelvik-vcfg-"));
    dirs.push(root);
    expect(loadVisualConfig(root)).toEqual({ problems: [] });
    mkdirSync(join(root, ".kaelvik"));
    writeFileSync(join(root, ".kaelvik/visual.json"), "{nope");
    expect(loadVisualConfig(root).problems[0]).toContain("not valid JSON");
  });

  it("parses viewports and single checks", () => {
    expect(parseViewport("tablet")).toMatchObject({ name: "tablet", width: 768, mobile: true });
    expect(parseViewport("nope")).toBeUndefined();
    expect(parseViewport({ width: 10, height: 10 })).toMatchObject({ width: 200, height: 200 });
    expect(typeof parseCheck({ name: "x", url: "javascript:alert(1)" })).toBe("string");
    expect(parseCheck({ name: "x", url: "http://localhost/" })).toMatchObject({
      viewports: [{ name: "desktop" }],
    });
  });
});

describe("verification", () => {
  const files = { exists: () => false, read: () => undefined };
  it("adds the visual checks when front-end files change and the project has them", () => {
    const plan = (changed: string[], visual: boolean) =>
      planVerification("/r", changed, DEFAULT_VERIFY, undefined, { files, visual }).map(
        (item) => item.command,
      );
    expect(plan(["src/app.css"], true)).toEqual(["visual"]);
    expect(plan(["src/App.tsx"], true)).toEqual(["visual"]);
    expect(plan(["src/app.css"], false)).toEqual([]);
    expect(plan(["README.md"], true)).toEqual([]);
    // In an explicit list, `visual` and `visual:names` are visual commands.
    const explicit = planVerification(
      "/r",
      ["a.ts"],
      { ...DEFAULT_VERIFY, commands: ["pnpm test", "visual:home,about"] },
      undefined,
      { files },
    );
    expect(explicit.map((item) => item.kind)).toEqual(["custom", "visual"]);
  });

  it("runs a visual command through the checker, names and all, and blocks without one", async () => {
    const asked: (string[] | undefined)[] = [];
    let stopped = 0;
    const run = async (visual: Parameters<typeof createVerifier>[0]["visual"]) => {
      const verifier = createVerifier({
        root: "/r",
        runner: { invoke: async () => ({ content: "exit code 0\n", isError: false }) },
        settings: { ...DEFAULT_VERIFY, commands: ["visual:home"] },
        files,
        ...(visual === undefined ? {} : { visual }),
      });
      const steps = verifier.check({
        round: 1,
        results: [
          {
            role: "tool",
            toolCallId: "1",
            toolName: "file_edit",
            content: "",
            isError: false,
            details: { review: { path: ".kaelvik/visual.json" } },
          },
        ],
        signal: new AbortController().signal,
      });
      for (;;) {
        const next = await steps.next();
        if (next.done) return next.value;
      }
    };
    const failed = await run({
      configured: () => true,
      verify: async (names, changedConfig) => {
        asked.push(names);
        return { status: "failed", output: `✗ home @ desktop changed=${changedConfig}` };
      },
      stopServer: async () => {
        stopped += 1;
      },
    });
    expect(asked).toEqual([["home"]]);
    expect(failed.status === "checked" && failed.report.commands[0]?.output).toBe(
      "✗ home @ desktop changed=true",
    );
    expect(failed.status === "checked" && failed.feedback).toContain("baseline images");
    expect(stopped).toBe(0);
    const blocked = await run(undefined);
    expect(blocked.status === "checked" && blocked.report.status).toBe("blocked");
  });

  it("formats a run with regions, allowances and the warning about the project file", () => {
    const text = formatVisualRun(
      {
        status: "failed",
        notes: [],
        results: [
          {
            check: "home",
            viewport: {
              name: "mobile",
              width: 390,
              height: 844,
              deviceScaleFactor: 3,
              mobile: true,
            },
            status: "failed",
            diffPixels: 1200,
            ratio: 0.0012,
            allowed: { pixels: 0, ratio: 0 },
            regions: [
              { x: 10, y: 20, width: 100, height: 40, pixels: 1200, element: 'button#buy "Buy"' },
            ],
            baseline: ".kaelvik/visual/home/mobile.png",
            current: ".kaelvik/visual/.results/home/mobile.current.png",
            diff: ".kaelvik/visual/.results/home/mobile.diff.png",
          },
        ],
      },
      true,
    );
    expect(text).toContain("✗ home @ mobile (390×844 @3x mobile): 1200 pixels differ");
    expect(text).toContain('x 10–110, y 20–60 (100×40): button#buy "Buy"');
    expect(text).toContain("visual.json was changed in this run");
    expect(text).toContain("only the person can accept a new baseline");
  });
});
