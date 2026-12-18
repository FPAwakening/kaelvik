import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("a message sent while the run is still in its first turn", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) => {
      const last = lastOf(body);
      // This one message leaves the model thinking far longer than the test:
      // the window closes before any turn ends.
      if (last.role === "user" && last.text.includes("慢慢想")) {
        return { delay: 60_000, text: "太晚了" };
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

  it("survives the window closing before the first answer", async () => {
    await app.say("慢慢想", { wait: false });
    // The request is in flight at the model before the window goes away.
    await app.sleep(1500);
    await app.close();
    app = await launch(box, model);
    await app.until(`document.querySelectorAll(".thread .msg").length >= 1`);
    assert.equal(await app.ev(`document.querySelector(".thread .msg.user").innerText`), "慢慢想");
  });
});
