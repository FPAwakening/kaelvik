// Drives the built desktop app through its real window, against a scripted
// model and a data directory of its own. Nothing here needs a real model or
// touches the person's settings, so the suite gives the same answer every run.
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureRequestMetrics } from "./fixture-metrics.mjs";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const electron = createRequire(join(desktop, "package.json"))("electron");
// Picture checks reuse the runtime's PNG decoder rather than a dependency of their own.
const { PNG } = createRequire(join(desktop, "../..", "packages/agent-runtime/package.json"))(
  "pngjs",
);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((resolve) => {
    const socket = createSocket();
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

/**
 * A model that says what the test tells it to. `reply` is given each request
 * (its messages, tools and system text) and returns the turn: some text,
 * some tool calls, or both. Every request is kept in `requests`.
 */
export async function startModel(reply) {
  const requests = [];
  const server = createServer(async (request, response) => {
    // The settings page asks the service for its model catalogue.
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "fake-alpha" }, { id: "fake-beta" }, { id: "scripted" }],
        }),
      );
      return;
    }
    const metrics = fixtureRequestMetrics(response);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const turn = (await reply(body, requests.length)) ?? {};
    if (turn.delay !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, turn.delay));
    }
    if (turn.status !== undefined) {
      response.writeHead(turn.status, {
        "content-type": "application/json",
        // A failing turn may say how soon to try again, so retries need not wait out the backoff.
        ...(turn.retryAfterMs === undefined ? {} : { "retry-after-ms": String(turn.retryAfterMs) }),
      });
      response.end(JSON.stringify({ error: { message: turn.error ?? "refused" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data) => {
      metrics.firstEvent();
      return response.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    if (turn.thinking) {
      send({ choices: [{ delta: { reasoning_content: turn.thinking } }] });
    }
    if (turn.text) send({ choices: [{ delta: { content: turn.text } }] });
    if (turn.pieces) {
      for (const piece of turn.pieces) {
        send({ choices: [{ delta: { content: piece } }] });
        if (turn.pieceDelay !== undefined) await sleep(turn.pieceDelay);
      }
    }
    const calls = turn.calls ?? [];
    calls.forEach((call, index) => {
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index,
                  id: `call_${requests.length}_${index}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
                },
              ],
            },
          },
        ],
      });
    });
    send({
      choices: [
        {
          delta: {},
          finish_reason: turn.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop"),
        },
      ],
    });
    metrics.usage(100, 10);
    send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The pages of the sidebar, in order, as the tests name them. */
const NAV = {
  工作台: "home",
  会话: "session",
  多模型会议: "meetings",
  群聊: "groups",
  扩展中心: "market",
  定时任务: "schedules",
  用量洞察: "insights",
  设置: "settings",
};

/** The usual two-step script: what to do first, then what to say once the tools have answered. */
export function steps(...turns) {
  return (_body, count) => turns[Math.min(count, turns.length) - 1];
}

/** What the last message of a request is: the user's text, or the result of a tool. */
export function lastOf(body) {
  const message = body.messages.at(-1);
  return {
    role: message.role,
    text: typeof message.content === "string" ? message.content : JSON.stringify(message.content),
  };
}

/** A project directory with the given files, and a data directory, both thrown away by `dispose`. */
/**
 * On Windows a new data directory has no credential-store key yet: Chromium
 * makes one on first use and writes it to "Local State" some ten seconds
 * later, and until then the app holds back what it would seal. Every sandbox
 * would pay that wait. The key is wrapped for the person, not for the
 * directory, so the first sandbox to finish leaves its "Local State" as a seed
 * and later ones start with it. `fresh` asks for the real first start.
 */
const seedFile = join(tmpdir(), "kaelvik-e2e-seed", "Local State");
const seeding = process.platform === "win32" && process.env.KAELVIK_E2E_FRESH !== "1";
const hasWrapperKey = (file) => {
  try {
    return /"os_crypt"\s*:\s*\{[^}]*"(encrypted_key|app_bound_encrypted_key)"/s.test(
      readFileSync(file, "utf8"),
    );
  } catch {
    return false;
  }
};

export function sandbox(files = {}, { fresh = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-e2e-"));
  const workspace = join(root, "project");
  const data = join(root, "data");
  mkdirSync(workspace);
  mkdirSync(data);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  }
  if (seeding && !fresh && hasWrapperKey(seedFile)) {
    copyFileSync(seedFile, join(data, "Local State"));
  }
  return {
    workspace,
    data,
    dispose: () => {
      const made = join(data, "Local State");
      if (seeding && !hasWrapperKey(seedFile) && hasWrapperKey(made)) {
        try {
          mkdirSync(dirname(seedFile), { recursive: true });
          copyFileSync(made, `${seedFile}.${process.pid}`);
          renameSync(`${seedFile}.${process.pid}`, seedFile);
        } catch {
          // Another run left one first, or the directory is not writable: the next sandbox waits as before.
        }
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

/**
 * Linux machines without a desktop session have no keyring, and the app then stores no
 * conversations at all. Chromium's "basic" store stands in there, so the suite tests storing too.
 */
export const keyring = process.platform === "linux" ? ["--password-store=basic"] : [];

/** Starts the app on `box` talking to `model`, and returns the means to drive its window. */
export async function launch(
  box,
  model,
  extraEnv = {},
  {
    mockCsvSave = false,
    mockMarketAuthor = false,
    mockMarketDev = false,
    mockHoronSync = false,
  } = {},
) {
  const port = await freePort();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name !== "ELECTRON_RUN_AS_NODE" && !name.startsWith("KAELVIK_"),
    ),
  );
  // With KAELVIK_E2E_APP the same tests drive a packaged build instead of the one in this checkout.
  const packaged = process.env.KAELVIK_E2E_APP;
  const flags = [`--remote-debugging-port=${port}`, ...keyring];
  // An overlapping Windows window must not suspend the test renderer between inputs.
  if (process.platform === "win32") flags.push("--disable-backgrounding-occluded-windows");
  // Only this test entry substitutes the native dialog. Packaged builds always run unchanged.
  const entry = mockHoronSync
    ? join(desktop, "e2e", "fixtures", "horon-sync.mjs")
    : mockMarketDev
      ? join(desktop, "e2e", "fixtures", "market-dev.mjs")
      : mockMarketAuthor
        ? join(desktop, "e2e", "fixtures", "market-author.mjs")
        : mockCsvSave
          ? join(desktop, "e2e", "fixtures", "csv-save.mjs")
          : ".";
  const [program, args] =
    packaged === undefined
      ? [electron, [...flags, entry, box.workspace]]
      : [packaged, [...flags, box.workspace]];
  // KAELVIK_E2E_LOG names a file that collects what the app prints, for when a test needs explaining.
  const log = process.env.KAELVIK_E2E_LOG;
  const child = spawn(program, args, {
    cwd: desktop,
    stdio:
      log === undefined || log === ""
        ? "ignore"
        : ["ignore", openSync(log, "a"), openSync(log, "a")],
    env: {
      ...env,
      KAELVIK_USER_DATA: box.data,
      KAELVIK_NO_ENV_FILE: "1",
      KAELVIK_MODEL_BASE_URL: model.url,
      KAELVIK_MODEL_NAME: "scripted",
      KAELVIK_MODEL_API_KEY: "e2e-key-not-a-secret",
      ...(keyring.length > 0 ? { KAELVIK_E2E_PLAIN_KEY: "1" } : {}),
      ...extraEnv,
    },
  });
  let target;
  for (let tries = 0; tries < 60 && target === undefined; tries += 1) {
    await sleep(500);
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = pages.find((page) => page.type === "page");
    } catch {
      // Not listening yet.
    }
  }
  if (target === undefined) throw new Error("the app did not open a window");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => {
    socket.onopen = resolve;
  });
  let next = 0;
  const waiting = new Map();
  const errors = [];
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
    if (data.method === "Runtime.exceptionThrown") {
      errors.push(data.params.exceptionDetails.exception?.description ?? "unknown page error");
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      next += 1;
      waiting.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  const ev = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.result?.exceptionDetails !== undefined) {
      throw new Error(
        `in the page: ${result.result.exceptionDetails.exception?.description ?? expression}`,
      );
    }
    return result.result?.result?.value;
  };
  const until = async (expression, ms = 60000) => {
    for (let waited = 0; waited < ms; waited += 200) {
      if ((await ev(expression)) === true) return;
      await sleep(200);
    }
    const active = await ev(
      `document.activeElement?.tagName + "." + (document.activeElement?.className ?? "")`,
    ).catch(() => "unknown");
    throw new Error(`timed out waiting for: ${expression} (activeElement: ${active})`);
  };
  const setValue = (selector, value, proto = "HTMLInputElement") =>
    ev(`(() => {
      const element = ${selector};
      Object.getOwnPropertyDescriptor(${proto}.prototype, "value").set.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event(${proto === "HTMLSelectElement" ? '"change"' : '"input"'}, { bubbles: true }));
      return true;
    })()`);
  /** The centre of `selector`'s box in viewport pixels, or null when it has none (hidden or absent). */
  const centre = (selector) =>
    ev(`(() => {
      const el = ${selector};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0
        ? { x: r.x + r.width / 2, y: r.y + r.height / 2 }
        : null;
    })()`);
  /** One real mouse click at viewport coordinates through Chromium's input pipeline: hit-testing applies. */
  const press = async (x, y, button = "left", clickCount = 1) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      clickCount,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      clickCount,
    });
  };
  /** Where real input must go to land on `selector`: its centre, measured again after the pointer has been moved there.
   *
   * Moving the pointer makes the renderer finish style and layout work it had left pending — a container query resolves against its container only then — which can move the element out from under coordinates measured a moment earlier. Aiming before pressing means the press is hit-tested where the element now is. */
  const aim = async (selector, what) => {
    let point = await centre(selector);
    if (point === null) throw new Error(`${what}: nothing to hit at ${selector}`);
    for (let pass = 0; pass < 4; pass += 1) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "none" });
      const now = await centre(selector);
      if (now === null) throw new Error(`${what}: nothing to hit at ${selector}`);
      if (Math.abs(now.x - point.x) < 0.5 && Math.abs(now.y - point.y) < 0.5) return now;
      point = now;
    }
    return point;
  };
  const KEYCODES = {
    l: { code: 76, key: "l" },
    Enter: { code: 13, key: "Enter", text: "\r" },
    Escape: { code: 27, key: "Escape" },
    Backspace: { code: 8, key: "Backspace" },
    Tab: { code: 9, key: "Tab" },
    Delete: { code: 46, key: "Delete" },
    ArrowUp: { code: 38, key: "ArrowUp" },
    ArrowDown: { code: 40, key: "ArrowDown" },
    ArrowLeft: { code: 37, key: "ArrowLeft" },
    ArrowRight: { code: 39, key: "ArrowRight" },
  };
  const idle = `!document.querySelector('.composer .send-btn:is([aria-label="停止"], [aria-busy="true"])')`;

  await send("Runtime.enable");
  // Any view will do: a restarted app may come back on the conversation it left open.
  await until(`!!document.querySelector(".nav button")`, 30000);
  const app = {
    /** The debugging port: every window of this app shows up there as a page. */
    port,
    pid: child.pid,
    ev,
    until,
    sleep,
    setValue,
    /** Select a fixture from this test's project in a real Chromium file input. */
    async chooseFile(selector, name) {
      if (!/^[a-z0-9_-]+\.[a-z0-9]+$/i.test(name)) throw new Error("Expected a fixture filename");
      const { root } = (await send("DOM.getDocument")).result;
      const { nodeId } = (await send("DOM.querySelector", { nodeId: root.nodeId, selector }))
        .result;
      if (!nodeId) throw new Error(`No file input at ${selector}`);
      const result = await send("DOM.setFileInputFiles", {
        nodeId,
        files: [join(box.workspace, name)],
      });
      if (result.error) throw new Error(result.error.message);
    },
    /** Picks `label` in the pick menu whose toggle button `selector` finds. */
    async pick(selector, label) {
      await ev(`${selector}.click()`);
      await until(
        `[...document.querySelectorAll(".pick-menu button")].some((b) => b.textContent === ${JSON.stringify("LABEL")})`.replace(
          '"LABEL"',
          JSON.stringify(label),
        ),
      );
      await ev(
        `[...document.querySelectorAll(".pick-menu button")].find((b) => b.textContent === ${JSON.stringify("LABEL")}).click()`.replace(
          '"LABEL"',
          JSON.stringify(label),
        ),
      );
      await sleep(150);
    },
    errors,
    /** What a real click at `selector`'s centre would hit: "absent", "collapsed", "offscreen", "covered", or "self" when the element itself (or a child) is what gets it. */
    async hitAt(selector) {
      if ((await ev(`!${selector}`)) === true) return "absent";
      if ((await centre(selector)) === null) return "collapsed";
      const point = await aim(selector, "hitAt");
      return ev(`(() => {
        const el = ${selector};
        if (!el) return "absent";
        const hit = document.elementFromPoint(${point.x}, ${point.y});
        if (hit === null) return "offscreen";
        return el.contains(hit) || hit.contains(el) ? "self" : "covered";
      })()`);
    },
    /** Clicks `selector`'s centre with real input; a covered or off-screen element gets nothing, unlike `.click()` which always fires.
     *
     * With `until`, the click is only done once that expression holds: a press
     * that landed on a row the layout had just moved out from under it is
     * aimed and pressed again, instead of leaving the caller to wait out a
     * timeout on a result that was never triggered. */
    async click(selector, { until: done, ms = 3000 } = {}) {
      for (let attempt = 0; ; attempt += 1) {
        const point = await aim(selector, "click");
        await press(point.x, point.y);
        if (done === undefined) return;
        try {
          await until(done, ms);
          return;
        } catch (error) {
          if (attempt >= 2) throw error;
        }
      }
    },
    /** Right-clicks `selector`'s centre with real input, for context menus. */
    async rightClick(selector) {
      const point = await aim(selector, "rightClick");
      await press(point.x, point.y, "right");
    },
    /** Inserts text at whatever has focus, as real typing would. */
    type: (text) => send("Input.insertText", { text }),
    /** Real wheel input at viewport coordinates through Chromium's input pipeline. */
    async wheel(x, y, deltaY) {
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
    },
    /** Presses a named key (Enter, Escape, Backspace, Tab, arrows, Delete) with real key events. */
    async key(name, modifiers = 0) {
      const key = KEYCODES[name];
      if (key === undefined) throw new Error(`unknown key: ${name}`);
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers,
        key: key.key,
        code: key.key,
        windowsVirtualKeyCode: key.code,
        nativeVirtualKeyCode: key.code,
        ...(key.text === undefined ? {} : { text: key.text }),
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers,
        key: key.key,
        code: key.key,
        windowsVirtualKeyCode: key.code,
        nativeVirtualKeyCode: key.code,
      });
    },
    /** Drags from `selector`'s centre by `dx`,`dy` with a real held button, in steps so hover/resize logic sees the travel. */
    async drag(selector, dx, dy, steps = 6) {
      const from = await aim(selector, "drag");
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x,
        y: from.y,
        button: "none",
      });
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button: "left",
        clickCount: 1,
      });
      for (let step = 1; step <= steps; step += 1) {
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: from.x + (dx * step) / steps,
          y: from.y + (dy * step) / steps,
          button: "left",
          buttons: 1,
        });
        await sleep(30);
      }
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: from.x + dx,
        y: from.y + dy,
        button: "left",
        clickCount: 1,
      });
    },
    /** Compares the window against a committed baseline under e2e/shots/<platform>/; writes the baseline instead when KAELVIK_E2E_SHOTS_UPDATE is set or none exists. Fails when more than `tolerance` (fraction) of pixels differ meaningfully. */
    async expectShot(name, tolerance = 0.02) {
      const taken = await send("Page.captureScreenshot", { format: "png" });
      if (taken.result?.data === undefined) throw new Error("could not capture the window");
      const folder = join(desktop, "e2e", "shots", process.platform);
      const file = join(folder, `${name}.png`);
      const actual = PNG.sync.read(Buffer.from(taken.result.data, "base64"));
      if (process.env.KAELVIK_E2E_SHOTS_UPDATE !== undefined || !existsSync(file)) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(file, PNG.sync.write(actual));
        return;
      }
      const base = PNG.sync.read(readFileSync(file));
      if (base.width !== actual.width || base.height !== actual.height) {
        throw new Error(
          `${name}: window size changed from ${base.width}x${base.height} to ${actual.width}x${actual.height}`,
        );
      }
      // A pixel counts only when a channel moves by more than anti-aliasing noise.
      let changed = 0;
      for (let i = 0; i < actual.data.length; i += 4) {
        const d = Math.max(
          Math.abs(actual.data[i] - base.data[i]),
          Math.abs(actual.data[i + 1] - base.data[i + 1]),
          Math.abs(actual.data[i + 2] - base.data[i + 2]),
        );
        if (d > 24) changed += 1;
      }
      const ratio = changed / (actual.data.length / 4);
      if (ratio > tolerance) {
        const out = join(folder, `${name}.actual.png`);
        writeFileSync(out, PNG.sync.write(actual));
        throw new Error(
          `${name}: ${(ratio * 100).toFixed(1)}% of pixels differ from the baseline (${out})`,
        );
      }
    },
    /** Opens a page by the text of its entry in the side navigation. */
    async open(label) {
      await ev(
        // The stable page identity does not depend on the current language or item position.
        `(() => { const all = [...document.querySelectorAll(".nav button")]; (all.find((b) => b.textContent.includes(${JSON.stringify(label)})) ?? all.find((b) => b.dataset.nav === ${JSON.stringify(NAV[label])})).click(); })()`,
      );
      await sleep(300);
    },
    /** Types a message and sends it, then waits for the agent to finish. `approve` answers every confirmation card that comes up. */
    async say(text, { wait = true, approve = false, queue = false } = {}) {
      await setValue(`document.querySelector(".composer textarea")`, text, "HTMLTextAreaElement");
      // During a run the send control steers; Ctrl+Enter is how a message queues.
      if (queue) {
        await ev(
          `document.querySelector(".composer textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))`,
        );
      } else {
        await ev(`document.querySelector(".composer .send-btn").click()`);
      }
      if (approve) {
        for (let n = 0; n < 6; n += 1) {
          await until(`!!document.querySelector(".gate:not(.plan)") || ${idle}`);
          if (await ev(`!!document.querySelector(".gate:not(.plan)")`)) await app.answer(true);
          else break;
        }
      }
      if (wait) await app.settle();
    },
    /** Waits until no run is in progress. */
    async settle(ms = 60000) {
      await sleep(400);
      await until(idle, ms);
      await sleep(300);
    },
    /** The text of the agent's last reply. */
    reply: () =>
      ev(`[...document.querySelectorAll(".thread .msg.assistant")].at(-1)?.innerText ?? ""`),
    /** The last error shown in the conversation, if any. */
    notice: () =>
      ev(`[...document.querySelectorAll(".thread .notice:not(.quiet)")].at(-1)?.textContent ?? ""`),
    /** The confirmation card on screen, as text; empty when there is none. */
    card: () => ev(`document.querySelector(".gate:not(.plan)")?.innerText ?? ""`),
    async answer(approve) {
      await ev(
        `document.querySelector(".gate:not(.plan) .btn.${approve ? "primary" : "danger"}").click()`,
      );
    },
    /** Switches how much the agent is asked, through the same composer control the person uses. */
    async setApproval(mode) {
      const label = mode === "ask" ? "逐条确认" : "自动执行";
      await until(`document.querySelectorAll(".seg.approval button").length === 2`);
      await ev(
        `[...document.querySelectorAll(".seg.approval button")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`,
      );
      await until(
        `[...document.querySelectorAll(".seg.approval button")].find((b) => b.textContent === ${JSON.stringify(label)}).getAttribute("aria-pressed") === "true"`,
      );
      await sleep(200);
    },
    /** Saves a picture of the window when KAELVIK_E2E_SHOTS names a folder; does nothing otherwise. */
    async shot(name) {
      const folder = process.env.KAELVIK_E2E_SHOTS;
      if (folder === undefined || folder === "") return;
      const picture = await send("Page.captureScreenshot", { format: "png" });
      if (picture.result?.data === undefined) return;
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `${name}.png`), Buffer.from(picture.result.data, "base64"));
    },
    resize: (width, height) =>
      send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      }),
    // Long enough for a first start to keep its key before it goes (about ten seconds on Windows).
    async close(patience = 20000) {
      // Asked to quit rather than killed, so it writes out what it holds (the key its
      // encrypted files depend on is only saved to disk on the way out).
      const exited = new Promise((resolve) => child.on("exit", resolve));
      void send("Browser.close");
      // The timer is cleared once the app has gone: left pending, it would hold this
      // test file's own process open for the rest of the patience after its last test.
      let giveUp;
      const quit = await Promise.race([
        exited.then(() => true),
        new Promise((done) => {
          giveUp = setTimeout(() => done(false), patience);
        }),
      ]);
      clearTimeout(giveUp);
      socket.close();
      if (!quit) {
        if (process.platform === "win32") {
          spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
        await Promise.race([exited, sleep(5000)]);
      }
      await sleep(300);
    },
  };
  // A restart may already be on the conversation it restored; pressing its nav
  // entry then would start a new one and lose it.
  const onSession = await ev(
    `[...document.querySelectorAll(".nav button")].find((b) => b.textContent.includes("会话"))?.getAttribute("aria-current") === "true"`,
  );
  if (!onSession) await app.open("会话");
  return app;
}
