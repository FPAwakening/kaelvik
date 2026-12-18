import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// A model that keeps asking for the same thing and getting the same answer is
// stopped instead of burning turns until the limit, and the person is told why.
describe("an agent going in circles", () => {
  let box;
  let model;
  let app;
  let requests = 0;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(() => {
      requests += 1;
      return { calls: [{ name: "file_list", arguments: { path: "." } }] };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("is stopped after a few identical results, with a way to carry on", async () => {
    await app.open("会话");
    await app.say("看看目录");
    assert.match(await app.notice(), /原地打转/);
    assert.ok(requests <= 8, `the run went on for ${requests} requests`);
    assert.ok(
      await app.ev(
        `[...document.querySelectorAll(".thread .notice button")].some((b) => b.textContent.includes("继续"))`,
      ),
    );
  });
});
