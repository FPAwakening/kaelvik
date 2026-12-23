import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const PAGE = `<!doctype html><title>workbench</title><body>
<h1>Kaelvik bench</h1>
<button id="b" onclick="document.getElementById('out').textContent='up and running'">check</button>
<div id="out"></div></body>`;

const FILES_PAGE = `<!doctype html><title>uploads</title><body>
<input id="f" type="file" multiple onchange="document.getElementById('out').textContent=[...this.files].map(f=>f.name).join(',')">
<div id="out"></div></body>`;

const PANE_PAGE = `<!doctype html><title>pane</title><body style="margin:0">
<div id="pad" style="position:fixed;inset:0" onclick="document.getElementById('out').textContent='hit '+event.clientX+','+event.clientY"></div>
<div id="out" style="position:fixed;top:4px;left:4px;background:#fff"></div>
<input id="in" style="position:fixed;top:28px;left:4px" oninput="document.getElementById('out').textContent='typed '+this.value">
<a href="/dl" download="demo.txt" style="position:fixed;top:60px;left:4px;width:60px;height:16px">dl</a>
<div id="box" draggable="true" style="position:fixed;top:90px;left:4px;width:40px;height:30px;background:#36c"
  ondragstart="event.dataTransfer.setData('text/plain','box')"></div>
<div id="zone" style="position:fixed;top:90px;left:200px;width:120px;height:60px;border:2px dashed #888"
  ondragover="event.preventDefault()" ondrop="event.preventDefault();document.getElementById('out').textContent='dropped '+event.dataTransfer.getData('text/plain')"></div>
<input type="file" id="f" style="position:fixed;top:140px;left:4px"
  onchange="document.getElementById('out').textContent='file '+this.files[0].name">
<div id="sel" style="position:fixed;top:170px;left:4px"
  onclick="getSelection().selectAllChildren(this)">copyme</div>
<a href="/child?x=1#spot" target="_blank" style="position:fixed;top:196px;left:4px;width:64px;height:22px">popup</a>
</body>`;

describe("driving a browser", () => {
  let box;
  let model;
  let app;
  let site;
  const webrtcReports = [];
  const release = Promise.withResolvers();
  let hold = false;
  before(async () => {
    box = sandbox({ "a.txt": "one\n", ".env": "TOKEN=never-leaves\n" });
    writeFileSync(
      join(box.workspace, "pixel.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    site = createServer((request, response) => {
      if (request.url === "/geometry") {
        response.setHeader("content-type", "text/html");
        response.end(`<!doctype html><title>geometry</title><body style="margin:0;height:9600px">
          <div id="crop" style="position:absolute;left:35px;top:9100px;width:170px;height:64px;background:lime"></div>
          <div style="position:absolute;left:0;right:0;top:9500px;height:100px;background:red"></div>`);
        return;
      }
      if (request.url === "/webrtc") {
        response.setHeader("content-type", "text/html");
        response.end(`<!doctype html><title>webrtc</title><body><script>
          // Two peer connections in this one page, wired to each other by hand.
          // Their only possible path is a direct UDP flow — even loopback host
          // candidates need real UDP sockets — so a completed connection means
          // the browser's UDP is open; never connecting means it is not.
          const report = (state) => fetch("/webrtc-report?state=" + state).finally(() => {
            document.title = "webrtc-done";
          });
          (async () => {
            try {
              const a = new RTCPeerConnection();
              const b = new RTCPeerConnection();
              a.onicecandidate = (event) => { if (event.candidate) void b.addIceCandidate(event.candidate); };
              b.onicecandidate = (event) => { if (event.candidate) void a.addIceCandidate(event.candidate); };
              a.oniceconnectionstatechange = () => {
                if (a.iceConnectionState === "connected" || a.iceConnectionState === "completed") report("connected");
              };
              a.createDataChannel("probe");
              const offer = await a.createOffer();
              await a.setLocalDescription(offer);
              await b.setRemoteDescription(offer);
              const answer = await b.createAnswer();
              await b.setLocalDescription(answer);
              await a.setRemoteDescription(answer);
              setTimeout(() => report("blocked"), 5000);
            } catch {
              report("error");
            }
          })();
        </script></body>`);
        return;
      }
      if (request.url?.startsWith("/webrtc-report")) {
        webrtcReports.push(new URL("http://x" + request.url).searchParams.get("state"));
        response.end("ok");
        return;
      }
      if (request.url === "/dl") {
        response.setHeader("content-disposition", 'attachment; filename="demo.txt"');
        response.end("the file the pane downloaded\n");
        return;
      }
      response.setHeader("content-type", "text/html");
      response.end(
        request.url === "/files" ? FILES_PAGE : request.url === "/pane" ? PANE_PAGE : PAGE,
      );
    });
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${site.address().port}`;
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.text === "preview link")
        return { text: `[Preview](${url}/from-chat?case=1#section)` };
      const tool = [...body.messages].reverse().find((message) => message.role === "tool");
      if (last.text.includes("Images produced") && tool?.content.includes("pixel.png"))
        return { text: "看到项目图片了。" };
      if (last.role === "tool") {
        if (hold) {
          hold = false;
          return release.promise;
        }
        return { text: `结果：${last.text.slice(0, 200)}` };
      }
      if (last.text === "hold") {
        hold = true;
        return { calls: [{ name: "browser_read", arguments: {} }] };
      }
      if (last.text === "geometry")
        return { calls: [{ name: "browser_open", arguments: { url: `${url}/geometry` } }] };
      if (last.text === "crop")
        return { calls: [{ name: "browser_screenshot", arguments: { selector: "#crop" } }] };
      if (last.text === "whole")
        return { calls: [{ name: "browser_screenshot", arguments: { full_page: true } }] };
      if (last.text.includes("读取项目图片"))
        return { calls: [{ name: "file_read", arguments: { path: "pixel.png" } }] };
      if (last.text.includes("文件页"))
        return { calls: [{ name: "browser_open", arguments: { url: `${url}/files` } }] };
      if (last.text.includes("新标签"))
        return { calls: [{ name: "browser_tab_new", arguments: { url } }] };
      if (last.text.includes("标签列表"))
        return { calls: [{ name: "browser_tabs", arguments: {} }] };
      if (last.text.includes("关标签"))
        return { calls: [{ name: "browser_tab_close", arguments: {} }] };
      if (last.text.includes("传密钥文件"))
        return { calls: [{ name: "browser_upload", arguments: { index: 0, paths: [".env"] } }] };
      if (last.text.includes("污点命令"))
        return { calls: [{ name: "shell_run", arguments: { command: "echo tainted-ran" } }] };
      if (last.text.includes("上传"))
        return {
          calls: [
            { name: "browser_upload", arguments: { index: 0, paths: ["a.txt", "pixel.png"] } },
          ],
        };
      if (last.text.includes("打开"))
        return { calls: [{ name: "browser_open", arguments: { url } }] };
      if (last.text.includes("截屏"))
        return { calls: [{ name: "browser_screenshot", arguments: {} }] };
      if (last.text.includes("Images produced")) return { text: "看到页面截图了。" };
      if (last.text.includes("看看")) return { calls: [{ name: "browser_read", arguments: {} }] };
      if (last.text.includes("点"))
        return { calls: [{ name: "browser_click", arguments: { index: 0 } }] };
      return { text: "好的。" };
    });
    app = await launch(box, model);
    // Screenshots are only offered to a model the person marked as able to see.
    await app.open("设置");
    await app.until(
      `[...document.querySelectorAll("label.check")].some((label) => label.textContent.includes("支持图片输入"))`,
    );
    await app.ev(
      `[...document.querySelectorAll("label.check")].find((label) => label.textContent.includes("支持图片输入")).querySelector("input").click()`,
    );
    await app.ev(`document.querySelector(".settings .actions.save .btn.primary").click()`);
    await app.until(
      `document.querySelector(".settings .actions.save .sub")?.textContent === "已保存。"`,
      40000,
    );
    await app.open("会话");
  });
  after(async () => {
    release.resolve({ text: "done" });
    await app?.close();
    await model?.close();
    await new Promise((resolve) => site.close(resolve));
    box?.dispose();
  });

  it("opens a local page, reads it and clicks through it", async () => {
    await app.say("打开本地页面");
    assert.match(await app.reply(), /Opened\. Title: "workbench"/);
    await app.say("看看页面");
    assert.match(await app.reply(), /Kaelvik bench/);
    assert.match(await app.reply(), /\[0\] button check/);
    await app.say("点一下按钮");
    await app.say("看看页面");
    assert.match(await app.reply(), /up and running/);

    const before = model.requests.length;
    await app.say("截屏看看页面");
    assert.match(await app.reply(), /看到页面截图了/);
    const asked = model.requests[before];
    assert.ok(
      asked.tools.some((tool) => tool.function.name === "browser_screenshot"),
      "the vision-capable model is offered the screenshot tool",
    );
    const answer = model.requests[before + 1];
    assert.ok(
      answer.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === "image_url"),
      ),
      "the screenshot reached the model as an image",
    );
    await app.until(`!!document.querySelector(".tool-images img")`);
    const shown = await app.ev(`document.querySelector(".tool-images img")?.src ?? ""`);
    assert.match(shown, /^data:image\/jpeg;base64,/);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /browser/);
    assert.match(audit, /browser: screenshot/);
    assert.doesNotMatch(audit, /\/9j\/|data:image\/jpeg/);
  });

  it("drives extra tabs and uploads workspace files", async () => {
    await app.say("开个新标签页");
    assert.match(await app.reply(), /Title: "workbench"/);
    await app.say("标签列表");
    const tabs = await app.reply();
    assert.match(tabs, /\[0\]/);
    assert.match(tabs, /\[1\]/);
    assert.match(tabs, /\(this one\)/);
    await app.say("打开文件页面");
    await app.say("看看页面");
    assert.match(await app.reply(), /\[0\] input/);
    await app.say("上传文件");
    assert.match(await app.reply(), /a\.txt, pixel\.png/);
    await app.say("看看页面");
    assert.match(await app.reply(), /a\.txt,pixel\.png/);
    await app.say("关标签");
    assert.match(await app.reply(), /Closed tab/);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /browser: tab/);
    assert.match(audit, /browser: upload/);
  });

  it("never hands a protected file to a page, and asks before a command once a page was read", async () => {
    // The page would receive the file's bytes: what the core will not let the
    // agent read, it will not let the browser upload either.
    await app.say("传密钥文件");
    const refused = model.requests.at(-1).messages.at(-1);
    assert.equal(refused.role, "tool");
    assert.match(refused.content, /Refused to upload: "[.]env"/);
    assert.doesNotMatch(refused.content, /never-leaves/);

    // Reading a page brings outside content into the conversation. From then on a
    // command asks for the person even in automatic mode, and says why.
    await app.say("看看页面");
    await app.say("污点命令", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(await app.card(), /外部内容/);
    await app.answer(true);
    await app.settle();
    const ran = model.requests.at(-1).messages.at(-1);
    assert.equal(ran.role, "tool");
    assert.match(ran.content, /tainted-ran/);
  });

  it("reads a project image into the model and shows it", async () => {
    const before = model.requests.length;
    await app.say("读取项目图片");
    assert.match(await app.reply(), /看到项目图片了/);
    const answer = model.requests[before + 1];
    assert.ok(
      answer.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((part) =>
            part.image_url?.url?.startsWith("data:image/png;base64,iVBORw0KGgo"),
          ),
      ),
      "the file image reached the model as an image",
    );
    const shown = await app.ev(
      `[...document.querySelectorAll(".tool-images img")].some((image) => image.src.startsWith("data:image/png;base64,iVBORw0KGgo"))`,
    );
    assert.equal(shown, true);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /pixel\.png/);
    assert.doesNotMatch(audit, /iVBORw0KGgo/);
  });

  it("shows in the preview tab the page the agent's browser is on", async () => {
    const info = await app.ev(`window.kaelvik.browserInfo()`);
    assert.equal(info.ok, true);
    assert.match(info.url, /127\.0\.0\.1/);
    // The same page pinned on screen in the panel's preview tab.
    await app.ev(`document.querySelector(".panel .rail-open").click()`);
    await app.until(`!document.querySelector("#session").classList.contains("thin")`);
    await app.ev(
      `[...document.querySelectorAll(".panel .tabs button")].find((b) => b.textContent === "浏览器").click()`,
    );
    await app.until(`!!document.querySelector(".panel .browser-preview .browser-shot")`, 10000);
    // The hole reports its rect; the conversation's page is pinned there at that size.
    let sized = await app.ev(`window.kaelvik.browserInfo()`);
    for (let i = 0; i < 40 && (sized.viewport?.width ?? 0) <= 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      sized = await app.ev(`window.kaelvik.browserInfo()`);
    }
    assert.ok(sized.viewport.width > 0);
  });

  it("lets the person drive the browser from the preview pane", async () => {
    const url = `http://127.0.0.1:${site.address().port}`;
    // The pane's own status and chrome state.
    const status = await app.ev(`window.kaelvik.browserStatus()`);
    assert.equal(status.running, true);
    assert.ok(status.tabs >= 1);
    let view = await app.ev(`window.kaelvik.browserInfo()`);
    assert.equal(view.ok, true);
    assert.ok(view.viewport.width > 0);
    assert.ok(Array.isArray(view.tabs));
    // The address bar is held to the same policy as the agent's navigation.
    const denied = await app.ev(`window.kaelvik.browserNavigate("http://not-allowed.invalid/")`);
    assert.equal(denied.ok, false);
    // An allowed-but-dead address answers with a real error, not a fake "opened".
    const dead = await app.ev(`window.kaelvik.browserNavigate("http://127.0.0.1:59999/")`);
    assert.equal(dead.ok, false);
    assert.match(dead.error, /ERR_CONNECTION_REFUSED/);
    const gone = await app.ev(`window.kaelvik.browserNavigate(${JSON.stringify(`${url}/pane`)})`);
    assert.equal(gone.ok, true);
    view = await app.ev(`window.kaelvik.browserInfo()`);
    assert.match(view.url, /\/pane$/);
    // The pane pins the embedded page into its hole; the page renders there natively.
    const shown = await app.ev(
      `window.kaelvik.browserBounds({ rect: { x: 300, y: 100, width: 800, height: 600 } })`,
    );
    assert.equal(shown.ok, true);
    // A freshly pinned page takes a beat to produce its first compositor frame;
    // input in that window is dropped, exactly like clicking a painting browser.
    await new Promise((resolve) => setTimeout(resolve, 800));
    // The tab is the agent's, running or not: the person's input is dropped
    // until they take the tab over, and the agent gets it back only when the
    // person hands that exact page over again.
    const me = await app.ev("window.kaelvik.currentSession()");
    const hold = async () =>
      assert.equal(
        await app.ev(
          `window.kaelvik.browserInfo().then((r) => window.kaelvik.browserTakeOver("${me.id}", r.tabId))`,
        ),
        true,
      );
    const give = async () =>
      assert.equal(
        await app.ev(
          `window.kaelvik.browserInfo().then((r) => window.kaelvik.browserBindTab("${me.id}", r.tabId, r.navId))`,
        ),
        true,
      );
    const refused = await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 150, y: 120 })`);
    assert.equal(refused.ok, false);
    await app.say("看看页面");
    assert.doesNotMatch(await app.reply(), /hit 150,120/);
    await hold();
    // A click inside the hole lands on the page at those CSS pixels.
    await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 150, y: 120 })`);
    await give();
    await app.say("看看页面");
    assert.match(await app.reply(), /hit 150,120/);
    await hold();
    // Typing reaches the field the person clicked into.
    await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 30, y: 34 })`);
    await app.ev(`window.kaelvik.browserInput({ kind: "text", text: "abc" })`);
    await give();
    await app.say("看看页面");
    assert.match(await app.reply(), /typed abc/);
    await hold();
    // Pointer moves forward without disturbing the page.
    const moved = await app.ev(`window.kaelvik.browserInput({ kind: "move", x: 40, y: 60 })`);
    assert.equal(moved.ok, true);
    // Downloads land in the workspace's own directory and are audited.
    await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 20, y: 68 })`);
    let landed = false;
    for (let i = 0; i < 100 && !landed; i += 1) {
      landed = existsSync(join(box.workspace, ".kaelvik", "downloads", "demo.txt"));
      if (!landed) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(landed, "the download reached .kaelvik/downloads");
    // The completed event can land a beat after the file itself; poll briefly.
    let info = await app.ev(`window.kaelvik.browserInfo()`);
    for (let i = 0; i < 50 && !info.downloads?.some((item) => item.file === "demo.txt"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      info = await app.ev(`window.kaelvik.browserInfo()`);
    }
    assert.equal(info.ok, true);
    assert.ok(info.downloads.some((item) => item.file === "demo.txt"));
    // A press-move-release drag carries an HTML5 draggable across the page.
    await app.ev(
      `window.kaelvik.browserInput({ kind: "drag", x: 24, y: 105, toX: 260, toY: 120 })`,
    );
    await give();
    await app.say("看看页面");
    assert.match(await app.reply(), /dropped box/);
    await hold();
    // A page asking for a file hands the chooser to the pane; the person's pick lands.
    await app.ev(
      `(() => { window.__want = new Promise((resolve) => window.kaelvik.onBrowserFileWant(resolve)); return true; })()`,
    );
    await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 30, y: 150 })`);
    const want = await app.ev(`window.__want`);
    assert.equal(typeof want.nodeId, "number");
    const pick = await app.ev(
      `window.kaelvik.browserPickFile({ nodeId: ${want.nodeId}, path: ${JSON.stringify(join(box.workspace, "a.txt"))} })`,
    );
    assert.equal(pick.ok, true);
    await give();
    await app.say("看看页面");
    assert.match(await app.reply(), /file a\.txt/);
    await hold();
    // Ctrl-wheel zooms the page; Ctrl-C lifts the page's selection to the clipboard.
    await app.ev(`window.kaelvik.browserInput({ kind: "zoom", dir: 1 })`);
    const zoomed = await app.ev(`window.kaelvik.browserInfo()`);
    assert.ok(zoomed.zoom > 1);
    await app.ev(`window.kaelvik.browserInput({ kind: "click", x: 20, y: 178 })`);
    const copied = await app.ev(`window.kaelvik.browserInput({ kind: "copy" })`);
    assert.equal(copied.text, "copyme");
    // The pane grows and closes its own tabs; find searches the viewed page.
    const grown = await app.ev(`window.kaelvik.browserTabNew()`);
    assert.equal(grown.ok, true);
    const more = await app.ev(`window.kaelvik.browserInfo()`);
    assert.ok(more.tabs.length >= 2);
    const closed = await app.ev(`window.kaelvik.browserTabClose(${JSON.stringify(grown.id)})`);
    assert.equal(closed.ok, true);
    const found = await app.ev(`window.kaelvik.browserFind({ text: "copyme" })`);
    assert.equal(found.found, true);
    const missed = await app.ev(`window.kaelvik.browserFind({ text: "zzz-nothing" })`);
    assert.equal(missed.found, false);
    await app.ev(`window.kaelvik.browserFind({ text: "" })`);
    const framed = await app.ev(`window.kaelvik.browserCopyFrame()`);
    assert.equal(framed.ok, true);
    // The widen button grows the panel while the conversation stays.
    const before = await app.ev(
      `document.getElementById("session").style.getPropertyValue("--panel-w")`,
    );
    if (await app.ev(`document.querySelector(".browser-more").offsetWidth > 0`)) {
      await app.click(`document.querySelector(".browser-more")`);
    }
    await app.click(`document.querySelector(".browser-widen")`);
    const after = await app.ev(
      `document.getElementById("session").style.getPropertyValue("--panel-w")`,
    );
    assert.notEqual(before, after);
    assert.ok(Number.parseInt(after, 10) > Number.parseInt(before, 10));
    // The renderer owns the native bounds; wait for the page to fill its widened slot.
    const geometry = `window.kaelvik.browserInfo().then(({ viewport }) => ({
      viewport,
      rect: document.querySelector(".browser-shot").getBoundingClientRect().toJSON(),
      window: [innerWidth, innerHeight, devicePixelRatio]
    }))`;
    await app
      .until(
        `${geometry}.then(({ viewport, rect }) => rect.width > 0 && rect.height > 0 &&
        viewport?.width === Math.round(rect.width) && viewport.height === Math.round(rect.height))`,
        5000,
      )
      .catch(async (error) => {
        throw new Error(JSON.stringify(await app.ev(geometry)), { cause: error });
      });
    await app.ev(`window.kaelvik.browserHide()`);
    // Back takes the viewed tab to where it came from.
    const back = await app.ev(`window.kaelvik.browserAction("back")`);
    assert.equal(back.ok, true);
    view = await app.ev(`window.kaelvik.browserInfo()`);
    assert.doesNotMatch(view.url ?? "", /\/pane$/);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /browser: pane/);
    assert.match(audit, /demo\.txt from[^\n]*"target":"browser: download"/);
    assert.doesNotMatch(audit, /typed.*abc|"text"/);
  });

  it("zooms and copies the pictures and text in the thread", async () => {
    // A click on a tool picture opens the lightbox; Escape closes it.
    await app.ev(`document.querySelector(".tool-images img").click()`);
    await app.until(`!!document.querySelector(".zoom-back img")`);
    await app.ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
    await app.until(`!document.querySelector(".zoom-back")`);
    // The lightbox always shows a close control: clicking the picture toggles
    // actual size, where the picture covers the whole window, and the control
    // is still the way out.
    await app.ev(`document.querySelector(".tool-images img").click()`);
    await app.until(`!!document.querySelector(".zoom-close")`);
    await app.ev(`document.querySelector(".zoom-back img").click()`);
    await app.until(`!!document.querySelector(".zoom-back img.actual")`);
    await app.click(`document.querySelector(".zoom-close")`);
    await app.until(`!document.querySelector(".zoom-back")`);
    // A right-click on it offers view/copy; a right-click on a selection offers copy.
    await app.ev(
      `document.querySelector(".tool-images img").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 300, clientY: 200 }))`,
    );
    await app.until(`!!document.querySelector(".row-menu")`);
    const labels = await app.ev(
      `[...document.querySelectorAll(".row-menu button")].map((button) => button.textContent)`,
    );
    assert.ok(labels.length >= 2);
    await app.ev(`document.querySelector(".menu-backdrop").click()`);
    // Selected thread text gets a copy item of its own.
    await app.ev(`(() => {
      const node = document.querySelector(".thread").firstElementChild;
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 300, clientY: 200 }));
    })()`);
    await app.until(`!!document.querySelector(".row-menu")`);
    await app.ev(`document.querySelector(".menu-backdrop").click()`);
    await app.ev(`window.getSelection().removeAllRanges()`);
  });

  it("lets the person open the pane's browser before the agent does", async () => {
    // A fresh conversation: the agent never calls browser_* in it.
    await app.ev(
      `[...document.querySelectorAll(".project-sessions button")].find((b) => b.title.startsWith("新会话"))?.click()`,
    );
    await app.until(`document.querySelector(".thread")?.innerText.includes("描述你要完成")`, 15000);
    // Nothing started yet: the pane reports empty.
    const empty = await app.ev(`window.kaelvik.browserInfo()`);
    assert.equal(empty.ok, false);
    await app.click(`document.getElementById("open-browser")`);
    await app.until(`document.activeElement?.matches(".browser-bar .browser-address")`, 5000);
    assert.match(await app.ev(`document.activeElement.placeholder`), /localhost:3000/);
    const address = `127.0.0.1:${site.address().port}/pane`;
    await app.type(address);
    await app.key("Enter");
    await app.until(
      `document.querySelector(".browser-bar .browser-address")?.value === "http://${address}"`,
      10000,
    );
    let shot = await app.ev(`window.kaelvik.browserInfo()`);
    for (let i = 0; i < 40 && shot.ok !== true; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      shot = await app.ev(`window.kaelvik.browserInfo()`);
    }
    assert.equal(shot.ok, true);
    assert.match(shot.url ?? "", /\/pane$/);
    // And the page the person opened can be pinned into the pane's hole.
    const shown = await app.ev(
      `window.kaelvik.browserBounds({ rect: { x: 300, y: 100, width: 800, height: 600 } })`,
    );
    assert.equal(shown.ok, true);
    await app.ev(`window.kaelvik.browserHide()`);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /browser: pane/);
    // The start page's recent list has both the person's page and the agent's earlier ones.
    const history = await app.ev(`window.kaelvik.browserHistory()`);
    assert.equal(history.ok, true);
    const urls = history.items.map((item) => item.url);
    assert.ok(
      urls.some((url) => url.endsWith("/pane")),
      `pane visit missing from ${urls}`,
    );
    assert.ok(
      urls.some((url) => url === `http://127.0.0.1:${site.address().port}/`),
      `agent visit missing from ${urls}`,
    );
    assert.equal(history.items[0].url, `http://127.0.0.1:${site.address().port}/pane`);
  });

  it("opens a reply link in the pane and can edit, correct and retry the address", async () => {
    const field = `document.querySelector(".browser-bar .browser-address")`;
    const error = `document.querySelector(".browser-error")`;
    const enter = async (value) => {
      await app.key("l", process.platform === "darwin" ? 4 : 2);
      await app.until(
        `document.activeElement === ${field} && ${field}.selectionStart === 0 && ${field}.selectionEnd === ${field}.value.length`,
        5000,
      );
      await app.type(value);
      await app.key("Enter");
      await app.until(`!!${error}`, 10000);
      assert.equal(await app.ev(`${field}.value`), value);
    };
    await app.say("preview link");
    const link = `document.querySelector('.thread a[href*="/from-chat"]')`;
    await app.until(`!!${link}`, 5000);
    await app.click(link);
    const url = `http://127.0.0.1:${site.address().port}/from-chat?case=1#section`;
    await app.until(
      `${field}.value === "${url}" && !document.querySelector(".browser-home")`,
      10000,
    );
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).url, url);
    const history = await app.ev("window.kaelvik.browserHistory()");
    assert.equal(history.items[0].url, `http://127.0.0.1:${site.address().port}/from-chat`);
    assert.doesNotMatch(JSON.stringify(history.items), /case=1|#section/);
    const stale = await app.ev(
      `window.kaelvik.browserNavigate("${url}/old", undefined, "old-session")`,
    );
    assert.equal(stale.ok, false);
    await enter("file:///tmp");
    const invalid = await app.ev(`${error}.innerText`);
    await enter("not-allowed.invalid");
    assert.equal(await app.ev(`${error}.querySelector("button").textContent`), "复制地址");
    assert.notEqual(await app.ev(`${error}.innerText`), invalid);
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).url, url);
    await app.resize(640, 480);
    await app.sleep(350);
    const service = createServer((_req, res) => res.end(PAGE));
    const listen = (port) => new Promise((resolve) => service.listen(port, "127.0.0.1", resolve));
    const close = () => new Promise((resolve) => service.close(resolve));
    await listen(0);
    const port = service.address().port;
    await close();
    const target = `127.0.0.1:${port}/retry`;
    await enter(target);
    await app.sleep(1600);
    assert.match(await app.ev(`${error}.innerText`), /ERR_CONNECTION_REFUSED/);
    assert.equal(await app.ev(`${field}.value`), target);
    assert.equal(await app.hitAt(field), "self");
    assert.equal(await app.hitAt(`document.querySelector(".composer .send-btn")`), "self");
    assert.equal(
      await app.ev(`[".panel-body", ".browser-bar"].every((selector) => {
        const el = document.querySelector(selector);
        return el.scrollWidth <= el.clientWidth + 1;
      })`),
      true,
    );
    await listen(port);
    try {
      await app.click(`document.querySelector(".browser-error button")`);
      await app.until(`${field}.value === "http://${target}" && !${error}`, 10000);
      assert.equal((await app.ev("window.kaelvik.browserInfo()")).url, `http://${target}`);
      await app.shot("browser-narrow");
      const composer = `document.querySelector(".composer textarea")`;
      await app.click(composer);
      await app.type("keep my draft");
      await app.key("l", process.platform === "darwin" ? 4 : 2);
      await app.until(`document.activeElement === ${field}`, 5000);
      await app.key("Escape");
      await app.until(
        `document.activeElement === ${composer} && !document.querySelector(".panel.open")`,
        5000,
      );
      assert.equal(await app.ev(`${composer}.value`), "keep my draft");
      await app.setValue(composer, "", "HTMLTextAreaElement");
    } finally {
      await close();
    }
  });

  it("keeps the latest address when a slow page is replaced", async () => {
    const field = `document.querySelector(".browser-bar .browser-address")`;
    const slow = Promise.withResolvers();
    const service = createServer((request, response) => {
      if (request.url === "/slow") slow.resolve(response);
      else response.end(PAGE);
    });
    await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
    const host = `127.0.0.1:${service.address().port}`;
    const submit = async (path) => {
      await app.key("l", process.platform === "darwin" ? 4 : 2);
      await app.until(`document.activeElement === ${field}`, 5000);
      await app.type(host + path);
      await app.key("Enter");
    };
    try {
      await submit("/slow");
      const response = await Promise.race([slow.promise, app.sleep(5000)]);
      assert.ok(response, "the first navigation reached the server");
      await submit("/latest");
      await app.until(
        `${field}.value === "http://${host}/latest" && !document.querySelector(".browser-home")`,
        10000,
      );
      response.end(PAGE);
      await app.sleep(1600);
      assert.equal(await app.ev(`${field}.value`), `http://${host}/latest`);
      assert.equal(await app.ev(`!!document.querySelector(".browser-error")`), false);
      assert.equal((await app.ev("window.kaelvik.browserInfo()")).url, `http://${host}/latest`);
    } finally {
      service.closeAllConnections();
      await new Promise((resolve) => service.close(resolve));
    }
  });

  it("keeps an idle conversation's native page and isolates later events and downloads", async () => {
    await app.resize(1366, 850);
    await app.until(`!document.querySelector(".app.thin")`);
    const field = `document.querySelector(".browser-bar .browser-address")`;
    const origin = `http://127.0.0.1:${site.address().port}`;
    const here = await app.ev("window.kaelvik.currentSession()");
    const first = await app.ev("window.kaelvik.browserInfo()");
    await app.click(`document.querySelector(".browser-add")`);
    await app.until(`document.activeElement === ${field} && ${field}.value === ""`, 5000);
    const address = `${origin}/pane`;
    await app.type(address);
    await app.key("Enter");
    await app.until(
      `${field}.value === "${address}" && !!document.querySelector(".browser-bind")`,
      10000,
    );
    const tab = await app.ev(`document.querySelector(".browser-tabs").value`);
    const manual = await app.ev(`window.kaelvik.browserInfo("${tab}")`);
    assert.notEqual(first.tabId, tab);
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).tabId, first.tabId);
    await app.ev(`window.kaelvik.browserInput({tab:"${tab}",kind:"click",x:30,y:34})`);
    await app.ev(`window.kaelvik.browserInput({tab:"${tab}",kind:"text",text:"retained"})`);
    await app.ev(`window.kaelvik.browserInput({tab:"${tab}",kind:"click",x:20,y:68})`);
    await app.until(
      `window.kaelvik.browserInfo("${tab}").then(r => r.downloads?.some(d => d.file === "demo.txt"))`,
      10000,
    );
    await app.click(
      `[...document.querySelectorAll(".project-sessions button")].find((b) => b.title.startsWith("新会话"))`,
    );
    await app.until(
      `window.kaelvik.currentSession().then(s => !!s && s.id !== "${here.id}")`,
      15000,
    );
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).ok, false);
    for (let attempt = 0; ; attempt += 1) {
      await app.key("l", process.platform === "darwin" ? 4 : 2);
      try {
        await app.until(`document.activeElement === ${field}`, 2000);
        break;
      } catch (error) {
        if (attempt >= 2) throw error;
      }
    }
    await app.type(`${origin}/other`);
    await app.key("Enter");
    await app.until(
      `${field}.value === "${origin}/other" && !document.querySelector(".browser-home")`,
      10000,
    );
    const second = await app.ev("window.kaelvik.browserInfo()");
    assert.deepEqual(second.downloads, []);
    assert.equal(second.tabs.length, 1);
    assert.equal(
      await app.ev(`window.kaelvik.browserBindTab("${here.id}","${tab}",${manual.navId})`),
      false,
    );
    assert.equal(
      (await app.ev(`window.kaelvik.browserBounds({ sessionId:"${here.id}", tab:"${tab}" })`)).ok,
      false,
    );
    await app.click(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes("preview link"))`,
    );
    await app.until(`window.kaelvik.currentSession().then(s => s?.id === "${here.id}")`, 15000);
    await app.key("l", process.platform === "darwin" ? 4 : 2);
    await app.until(
      `${field}?.value === "${address}" && document.querySelector(".browser-tabs")?.value === "${tab}"`,
      10000,
    );
    assert.equal((await app.ev(`window.kaelvik.browserInfo("${tab}")`)).navId, manual.navId);
    assert.equal(
      await app.ev(`window.kaelvik.browserBindTab("${here.id}","${tab}",${manual.navId - 1})`),
      false,
    );
    await app.shot("browser-handoff");
    await app.click(`document.querySelector(".browser-bind")`);
    await app.until(`window.kaelvik.browserInfo().then(r => r.tabId === "${tab}")`, 5000);
    await app.say("看看页面");
    assert.match(await app.reply(), /typed retained/);
    // The agent has used the tab, so it is the agent's now: the person takes it back to click.
    assert.equal(
      (await app.ev(`window.kaelvik.browserInput({kind:"click",x:22,y:206})`)).ok,
      false,
    );
    assert.equal(await app.ev(`window.kaelvik.browserTakeOver("${here.id}","${tab}")`), true);
    await app.ev(`window.kaelvik.browserInput({kind:"click",x:22,y:206})`);
    const popup = `document.querySelector(".browser-popup .link-btn")`;
    await app.until(`!!${popup}`, 5000);
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).tabs.length, 2);
    await app.click(popup);
    await app.until(
      `${field}.value === "${origin}/child?x=1#spot" && !document.querySelector(".browser-home")`,
      10000,
    );
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).tabId, tab);
    await app.click(`document.querySelector(".browser-close")`);
    await app.until(`${field}.value === "${address}"`, 5000);
    await app.ev(`window.kaelvik.browserNavigate("${origin}/event-notify#latest")`);
    await app.until(`${field}.value === "${origin}/event-notify#latest"`, 5000);
    await app.ev(`window.kaelvik.setBrowser({persist:false})`);
    await app.until(`!!document.querySelector(".browser-home")`, 5000);
    assert.equal((await app.ev("window.kaelvik.browserInfo()")).ok, false);
  });

  it("captures offscreen elements and the scaled bottom of a long page", async () => {
    await app.say("geometry");
    assert.match(await app.reply(), /Title: "geometry"/);
    const measure = async (what) => {
      await app.say(what);
      assert.match(await app.reply(), /看到页面截图了/);
      return app.ev(`(async () => {
        const source = [...document.querySelectorAll(".tool-images img")].at(-1).src;
        const bytes = Uint8Array.from(atob(source.split(",")[1]), c => c.charCodeAt(0));
        const img = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
        const ctx = document.createElement("canvas").getContext("2d");
        const w = img.width, h = img.height;
        ctx.drawImage(img, Math.floor(w / 2), h - 8, 1, 1, 0, 0, 1, 1);
        img.close();
        return { w, h, color: [...ctx.getImageData(0,0,1,1).data] };
      })()`);
    };
    const full = await measure("whole");
    assert.ok(Math.abs(full.h - 7680) <= 1, JSON.stringify(full));
    assert.ok(full.color[0] > 240 && full.color[1] < 15, JSON.stringify(full));
    const crop = await measure("crop");
    assert.ok(Math.abs(crop.w / crop.h - 170 / 64) < 0.06, JSON.stringify(crop));
    assert.ok(crop.color[1] > 240 && crop.color[0] < 15, JSON.stringify(crop));
  });

  it("requires re-selection after handoff navigation, user takeover or a closed tab", async () => {
    const origin = `http://127.0.0.1:${site.address().port}`;
    await app.say("打开本地页面");
    await app.key("l", process.platform === "darwin" ? 4 : 2);
    const address = `document.querySelector(".browser-bar .browser-address")`;
    await app.until(`document.activeElement === ${address}`);
    await app.click(`document.querySelector(".browser-add")`);
    await app.until(`document.activeElement === ${address} && ${address}.value === ""`);
    await app.type(`${origin}/pane`);
    await app.key("Enter");
    const bind = async () => {
      const button = `document.querySelector(".browser-bind:not(:disabled)")`;
      await app.until(`!!${button}`);
      await app.click(button);
      await app.until(`window.kaelvik.browserInfo().then(r => r.handoff === "pending")`);
    };
    await bind();
    const selected = await app.ev("window.kaelvik.browserInfo()");
    const stale = async () => {
      const before = model.requests.length;
      await app.say("看看页面");
      assert.equal(model.requests.length, before);
      assert.equal(await app.ev(`document.querySelector(".composer textarea").value`), "看看页面");
      assert.match(await app.notice(), /交接已过期/);
    };
    await app.ev(`window.kaelvik.browserAction("reload", "${selected.tabId}")`);
    await app.until(`window.kaelvik.browserInfo().then(r => r.handoff === "stale")`);
    await stale();
    await bind();
    await app.say("hold", { wait: false });
    await app.until(`${address}.readOnly && window.kaelvik.browserInfo().then(r => !r.handoff)`);
    assert.equal(
      (await app.ev(`window.kaelvik.browserAction("reload", "${selected.tabId}")`)).ok,
      false,
    );
    assert.equal(
      (await app.ev(`window.kaelvik.browserNavigate("${origin}/other", "${selected.tabId}")`)).ok,
      false,
    );
    assert.equal(
      (
        await app.ev(
          `window.kaelvik.browserInput({tab:"${selected.tabId}", kind:"text", text:"test"})`,
        )
      ).ok,
      false,
    );
    const other = selected.tabs.find((tab) => tab.id !== selected.tabId);
    assert.equal((await app.ev(`window.kaelvik.browserAction("reload", "${other.id}")`)).ok, true);
    await app.click(`document.querySelector(".browser-takeover")`);
    await app.until(`window.kaelvik.browserInfo().then(r => r.handoff === "paused")`);
    release.resolve({ text: "done" });
    await app.settle();
    await app.say("看看页面");
    assert.match(await app.reply(), /Browser paused/);
    await bind();
    await app.ev(`window.kaelvik.browserTabClose("${selected.tabId}")`);
    await stale();
    await bind();
    await app.say("看看页面");
    assert.match(await app.reply(), /Kaelvik bench/);
  });

  it("adjudicates a page's requests per request and records the refusal", async () => {
    // example.com is outside the built-in allowlist: navigating the pane there
    // must be refused by the owning core, and the refusal must land in the audit.
    // Loopback pages — the rest of this file — keep working throughout, since
    // they never face adjudication.
    const before = existsSync(join(box.data, "audit.jsonl"))
      ? readFileSync(join(box.data, "audit.jsonl"), "utf8").length
      : 0;
    await app.click(`document.getElementById("open-browser")`);
    await app.until(`document.activeElement?.matches(".browser-bar .browser-address")`, 5000);
    await app.type("example.com");
    await app.key("Enter");
    await app.until(`!!document.querySelector(".browser-error")`, 10000);
    let audit = "";
    for (let i = 0; i < 40; i += 1) {
      audit = readFileSync(join(box.data, "audit.jsonl"), "utf8").slice(before);
      if (audit.includes("example.com")) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.match(audit, /example\.com/);
    assert.match(audit, /denied/);
    // And the pane still opens what the rules allow: the local page comes back.
    const address = `127.0.0.1:${site.address().port}/pane`;
    const field = `document.querySelector(".browser-bar .browser-address")`;
    await app.key("l", process.platform === "darwin" ? 4 : 2);
    await app.until(
      `document.activeElement === ${field} && ${field}.selectionStart === 0 && ${field}.selectionEnd === ${field}.value.length`,
      5000,
    );
    await app.type(address);
    await app.key("Enter");
    await app.until(`${field}?.value === "http://${address}"`, 10000);
    let shot = await app.ev(`window.kaelvik.browserInfo()`);
    for (let i = 0; i < 40 && shot.ok !== true; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      shot = await app.ev(`window.kaelvik.browserInfo()`);
    }
    assert.equal(shot.ok, true);
  });

  it("opens no direct WebRTC connectivity around the adjudicated requests", async () => {
    // The probe page wires two peer connections to each other: their only path
    // is a direct UDP flow, so connecting at all would prove the browser's UDP
    // is open around the network policy. With non-proxied UDP disabled the
    // connectivity checks have no socket to ride on and the pair never connects.
    const address = `127.0.0.1:${site.address().port}/webrtc`;
    await app.click(`document.getElementById("open-browser")`);
    await app.until(`document.activeElement?.matches(".browser-bar .browser-address")`, 5000);
    await app.type(address);
    await app.key("Enter");
    let report;
    for (let i = 0; i < 50 && report === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      report = webrtcReports[0];
    }
    assert.equal(report, "blocked", `the probe pair reached ${report ?? "nothing"}`);
  });

  it("rules the person's pages and the agent's separately, by the settings' two switches", async () => {
    // A name that resolves nowhere: refused by policy it never leaves the
    // machine; once the person's dimension is opened the refusal becomes the
    // network's own, which is the proof the rules stepped aside.
    const nowhere = "http://not-allowed.invalid/";
    const mine = await app.ev(`window.kaelvik.browserTabNew()`);
    assert.equal(mine.ok, true);
    const go = () =>
      app.ev(
        `window.kaelvik.browserNavigate(${JSON.stringify(nowhere)}, ${JSON.stringify(mine.id)})`,
      );
    assert.equal((await go()).blocked, true);
    // Opening the agent's dimension does nothing for a tab the person holds.
    let saved = await app.ev(`window.kaelvik.setBrowser({ open: { agent: true } })`);
    assert.deepEqual([saved.browser.openAgent, saved.browser.openHuman], [true, false]);
    assert.equal((await go()).blocked, true);
    saved = await app.ev(`window.kaelvik.setBrowser({ open: { agent: false, human: true } })`);
    assert.deepEqual([saved.browser.openAgent, saved.browser.openHuman], [false, true]);
    const opened = await go();
    assert.equal(opened.ok, false);
    assert.notEqual(opened.blocked, true);
    // Back to the default: both dimensions ruled again, at once.
    saved = await app.ev(`window.kaelvik.setBrowser({ open: { human: false } })`);
    assert.deepEqual([saved.browser.openAgent, saved.browser.openHuman], [false, false]);
    assert.equal((await go()).blocked, true);
    await app.ev(`window.kaelvik.browserTabClose(${JSON.stringify(mine.id)})`);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
