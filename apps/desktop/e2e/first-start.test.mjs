import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const replied = `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("好的。"))`;

/**
 * The very first start on a machine: no credential-store key exists yet, and
 * on Windows it takes some ten seconds to reach the disk. The window and the
 * first exchange do not wait for it; what is written does, and so does leaving.
 */
describe("the first start on a new data directory", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "x\n" }, { fresh: true });
    model = await startModel(() => ({ text: "好的。" }));
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("answers the first message before the conversation key is kept", async () => {
    const started = Date.now();
    app = await launch(box, model);
    await app.say("第一句话");
    await app.until(replied);
    await app.open("多模型会议");
    await app.until(`!!document.querySelector("[data-meet=direct]")`);
    if (process.platform === "win32") {
      // Elsewhere the credential store holds the wrapper at once and there is nothing to outrun.
      assert.ok(
        !existsSync(join(box.data, "conversations.key")),
        "the exchange finished and the meetings opened while the key was still on its way to the disk",
      );
      assert.ok(Date.now() - started < 9000, "the window did not wait for the key");
    }
    assert.deepEqual(app.errors, []);
  });

  it("keeps what was said when the app is left straight away", async () => {
    await app.close();
    assert.ok(existsSync(join(box.data, "conversations.key")), "the key was kept before leaving");
    app = await launch(box, model);
    await app.until(`window.kaelvik.listSessions().then((all) => all.length === 1)`, 20000);
    await app.until(
      `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("第一句话"))`,
      20000,
    );
    await app.until(replied, 20000);
    assert.deepEqual(app.errors, []);
  });
});
