import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// The suite's eval-driven `.click()` lands on whatever it names whether a
// pointer could reach it or not — a menu off the page and a button behind a
// dialog both pass. These cases go through real input and hit-testing instead.
describe("real input through the window", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(() => ({ text: "好的。" }));
    // The seeded model can see, so pictures really go out and the legend can be checked.
    app = await launch(box, model, { KAELVIK_MODEL_VISION: "1" });
    // Real input and screenshot baselines need CSS pixels and Chromium's input
    // pipeline to agree. Without the override the host display's scale factor
    // leaks in: screenshots double in size and drags land at the wrong offset.
    await app.resize(1280, 820);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("opens the project row's menu with a real right-click where a pointer can reach it", async () => {
    await app.open("工作台");
    await app.rightClick(`document.querySelector(".item.project .clip")`);
    await app.until(`!!document.querySelector(".item.project .row-menu")`);
    // On screen and hit-testable: a menu anchored off the page answers "offscreen" here.
    assert.equal(
      await app.hitAt(`document.querySelector(".item.project .row-menu button")`),
      "self",
    );
    // A real click on the backdrop closes it.
    await app.click(`document.querySelector(".menu-backdrop")`);
    await app.until(`!document.querySelector(".item.project .row-menu")`);
  });

  it("never reaches what a dialog covers", async () => {
    await app.click(`document.querySelector(".new-task-btn")`);
    await app.until(`!!document.querySelector(".palette.switcher")`);
    // The nav row is on screen but under the dialog: hit-testing says covered, so a real click does nothing.
    assert.equal(await app.hitAt(`document.querySelector(".nav button")`), "covered");
    // The dialog's look is pinned by a pixel baseline.
    await app.expectShot("switcher");
    await app.key("Escape");
    await app.until(`!document.querySelector(".palette.switcher")`);
    assert.equal(await app.hitAt(`document.querySelector(".nav button")`), "self");
  });

  it("drags the sidebar's resize handle wider with a real drag", async () => {
    const before = await app.ev(`document.querySelector(".side").getBoundingClientRect().width`);
    await app.drag(`document.querySelector(".side-resize")`, 60, 0);
    await app.until(
      `document.querySelector(".side").getBoundingClientRect().width > ${before + 30}`,
    );
  });

  it("types and presses keys as a person would", async () => {
    await app.open("会话");
    await app.click(`document.querySelector(".composer textarea")`);
    await app.type("真的输入");
    assert.equal(await app.ev(`document.querySelector(".composer textarea").value`), "真的输入");
    await app.key("Enter");
    await app.settle();
    assert.match(await app.reply(), /好的/);
  });

  it("closes an open pick menu on a press outside the main area", async () => {
    await app.open("设置");
    await app.ev(
      `document.querySelector('.pick > button[aria-label="搜索服务"]').scrollIntoView({ block: "center" })`,
    );
    await app.click(`document.querySelector('.pick > button[aria-label="搜索服务"]')`);
    await app.until(`!!document.querySelector(".pick-menu")`);
    // The sidebar sits outside the layer the in-view backdrop can cover; a
    // real press there must still dismiss the menu.
    await app.click(`document.querySelector(".nav button")`);
    await app.until(`!document.querySelector(".pick-menu")`);
  });

  it("offers clipboard actions on the composer's right-click menu", async () => {
    await app.open("会话");
    await app.setValue(
      `document.querySelector(".composer textarea")`,
      "先写好的",
      "HTMLTextAreaElement",
    );
    await app.ev(`window.kaelvik.copyText("剪贴板来的")`);
    await app.rightClick(`document.querySelector(".composer textarea")`);
    await app.until(`!!document.querySelector(".row-menu")`);
    const items = await app.ev(
      `[...document.querySelectorAll(".row-menu button")].map((b) => b.textContent)`,
    );
    assert.deepEqual(items, ["粘贴", "全选"]);
    await app.click(
      `[...document.querySelectorAll(".row-menu button")].find((b) => b.textContent === "粘贴")`,
    );
    await app.until(`document.querySelector(".composer textarea").value.includes("剪贴板来的")`);
  });

  it("numbers pasted pictures, inserts a reference on a chip click, and tells the model which is which", async () => {
    await app.open("会话");
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const paste = () =>
      app.ev(`(() => {
        const bytes = Uint8Array.from(atob("${png}"), (c) => c.charCodeAt(0));
        const data = new DataTransfer();
        data.items.add(new File([bytes], "", { type: "image/png" }));
        document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
        return true;
      })()`);
    await paste();
    await paste();
    await app.until(`document.querySelectorAll(".attach-row .attach-ref").length === 2`);
    assert.deepEqual(
      await app.ev(
        `[...document.querySelectorAll(".attach-row .attach-ref")].map((b) => b.textContent.trim())`,
      ),
      ["粘贴的图片 1", "粘贴的图片 2"],
    );
    // However many chips there are, the strip stays one row tall and scrolls sideways.
    assert.equal(
      await app.ev(`getComputedStyle(document.querySelector(".attach-row")).flexWrap`),
      "nowrap",
    );
    // Clicking a chip inserts its reference tag where the caret sits.
    await app.click(`document.querySelector(".attach-row .attach-ref")`);
    await app.until(
      `document.querySelector(".composer textarea").value.includes("[粘贴的图片 1]")`,
    );
    // The chip click keeps focus on the chip until the handler returns it to the
    // textarea a frame later — Enter before that would press the chip again.
    await app.until(`document.activeElement?.tagName === "TEXTAREA"`);
    await app.key("Enter");
    await app.settle();
    const request = model.requests.at(-1);
    const user = request.messages.findLast((m) => m.role === "user");
    const text =
      typeof user.content === "string"
        ? user.content
        : user.content.map((part) => part.text ?? "").join("");
    assert.match(text, /\[粘贴的图片 1\]/);
    assert.match(
      text,
      /<attached-images>\nimage 1: 粘贴的图片 1\nimage 2: 粘贴的图片 2\n<\/attached-images>/,
    );
    const pictures = Array.isArray(user.content)
      ? user.content.filter((part) => part.type === "image_url")
      : [];
    assert.equal(pictures.length, 2);
  });
});
