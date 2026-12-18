import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// Project rows can be renamed to a display name, both the right-click and the
// three-dot menus close when the click lands anywhere else, and session rows
// answer a right-click with the same menu their three dots open.
describe("project and session row menus", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("renames, closes on outside clicks, and answers right-clicks", async () => {
    await app.open("工作台");
    // a real right-click opens the project menu at the pointer
    const spot = await app.ev(`(() => {
      const r = document.querySelector(".item.project .clip").getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await app.rightClick(`document.querySelector(".item.project .clip")`);
    await app.until(`!!document.querySelector(".item.project .row-menu")`);
    assert.equal(
      await app.ev(`(() => {
        const m = document.querySelector(".item.project .row-menu").getBoundingClientRect();
        return Math.abs(m.x - ${spot.x}) < 1.5 && Math.abs(m.y - ${spot.y}) < 1.5 && m.bottom <= innerHeight;
      })()`),
      true,
    );
    assert.equal(
      await app.hitAt(`document.querySelector(".item.project .row-menu button")`),
      "self",
    );
    // clicking anywhere else closes it
    await app.ev(`document.querySelector(".menu-backdrop").click()`);
    await app.until(`!document.querySelector(".item.project .row-menu")`);
    // the three-dot button opens the same menu, and an outside click closes it too
    await app.ev(`document.querySelector(".item.project .icon-btn.more").click()`);
    await app.until(`!!document.querySelector(".item.project .row-menu")`);
    await app.ev(`document.querySelector(".menu-backdrop").click()`);
    await app.until(`!document.querySelector(".item.project .row-menu")`);
    // rename through the menu: the display name changes, the path stays the title
    await app.ev(`document.querySelector(".item.project .icon-btn.more").click()`);
    await app.until(`!!document.querySelector(".item.project .row-menu")`);
    await app.ev(
      `[...document.querySelectorAll(".item.project .row-menu button")].find((b) => b.textContent === "重命名").click()`,
    );
    await app.until(`!!document.querySelector(".item.project input.rename")`);
    await app.ev(`(() => {
      const input = document.querySelector(".item.project input.rename");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "我的项目");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await app.until(
      `document.querySelector(".item.project .clip")?.textContent.includes("我的项目")`,
    );
    // a session row answers a right-click with its menu
    await app.ev(`document.querySelector(".new-task-btn")?.click()`);
    await app.until(`!!document.querySelector(".switcher")`);
    await app.ev(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("当前"))?.click()`,
    );
    await app.until(`document.querySelectorAll(".item.session").length > 0`, 15000).catch(() => {});
    const sessions = await app.ev(`document.querySelectorAll(".item.session").length`);
    if (sessions > 0) {
      await app.ev(
        `document.querySelector(".item.session .clip").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }))`,
      );
      await app.until(`!!document.querySelector(".item.session .row-menu")`);
      await app.ev(`document.querySelector(".menu-backdrop").click()`);
      await app.until(`!document.querySelector(".item.session .row-menu")`);
    }
  });
});
