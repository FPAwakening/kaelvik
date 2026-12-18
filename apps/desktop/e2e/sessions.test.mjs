import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("conversations across restarts", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "user" && last.text.includes("激活网页工具")) {
        return { calls: [{ name: "tool_search", arguments: { names: ["web_fetch"] } }] };
      }
      return { text: `收到：${last.text}` };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("stores the conversation encrypted", async () => {
    await app.say("暗号是 tangerine-7");
    assert.equal(await app.reply(), "收到：暗号是 tangerine-7");
    await app.sleep(800);
    const stored = join(box.data, "conversations");
    const logs = readdirSync(stored).filter((name) => name.endsWith(".log"));
    assert.equal(logs.length, 1);
    for (const name of readdirSync(stored)) {
      assert.equal(
        readFileSync(join(stored, name)).includes("tangerine"),
        false,
        `${name} is not readable`,
      );
    }
  });

  it("lists it after a restart, opens it, and continues with what was said before", async () => {
    await app.close();
    app = await launch(box, model);
    // The conversation that was on screen when the window closed comes back by itself.
    await app.until(`document.querySelectorAll(".thread .msg").length === 2`);
    assert.equal(
      await app.ev(`document.querySelector(".thread .msg.user").innerText`),
      "暗号是 tangerine-7",
    );
    await app.say("再说一遍");
    const sent = model.requests.at(-1).messages.map((message) => message.role);
    assert.deepEqual(sent, ["system", "user", "assistant", "user"]);
  });

  it("reopens with the deferred tools its transcript activated", async () => {
    await app.say("激活网页工具");
    await app.reply();
    // The save must be on disk before the window closes, or nothing survives the restart.
    await app.sleep(800);
    await app.close();
    app = await launch(box, model);
    await app.until(`document.querySelectorAll(".thread .msg").length >= 2`);
    await app.say("再说一遍");
    const offered = model.requests.at(-1).tools.map((tool) => tool.function.name);
    assert.ok(offered.includes("web_fetch"), "activated tool comes back after a restart");
  });

  it("shows usage for every range on the workbench", async () => {
    await app.open("工作台");
    await app.until(`document.querySelectorAll(".range-tabs button").length === 4`);
    await app.ev(
      `[...document.querySelectorAll(".range-tabs button")].find((b) => b.textContent === "全部").click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".range-tabs button")].find((b) => b.textContent === "全部").getAttribute("aria-selected") === "true"`,
    );
    const meta = await app.ev(`document.querySelector(".card .meta").innerText`);
    assert.match(meta, /输入 [1-9]/);
    const ledger = readFileSync(join(box.data, "usage-ledger.jsonl"), "utf-8").trim().split("\n");
    assert.ok(ledger.length >= 1);
    for (const line of ledger) assert.equal(typeof JSON.parse(line).usage.inputTokens, "number");
  });

  it("forgets it once deleted", async () => {
    await app.ev(
      `document.querySelector('.item.session .icon-btn[aria-label^="删除会话"]').click()`,
    );
    await app.until(`document.querySelectorAll(".item.session").length === 0`);
    // The row goes at once but the record is held back a few seconds so the toast's 撤销 can bring it back.
    const dir = join(box.data, "conversations");
    for (let waited = 0; waited < 10_000; waited += 250) {
      if (!readdirSync(dir).some((name) => name.endsWith(".log"))) return;
      await app.sleep(250);
    }
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".log")),
      [],
    );
  });
});
