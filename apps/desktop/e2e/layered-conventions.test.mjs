import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("layered convention files", () => {
  let box;
  let model;
  let app;
  const requests = [];
  before(async () => {
    box = sandbox({
      "AGENTS.md": "root rules here",
      "packages/foo/AGENTS.md": "foo package rules: always run its own tests",
      "packages/foo/src/index.ts": "export const x = 1;\n",
    });
    model = await startModel((body) => {
      requests.push(body);
      const last = lastOf(body);
      if (last.role === "tool") {
        return { text: "读完了。" };
      }
      if (last.text.includes("读一下")) {
        return {
          calls: [{ name: "file_read", arguments: { path: "packages/foo/src/index.ts" } }],
        };
      }
      return { text: "好的。" };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("touching a file in a subdirectory brings that directory's instructions into the conversation", async () => {
    await app.say("读一下 packages/foo/src/index.ts");
    const saw = requests.find((request) =>
      JSON.stringify(request).includes("foo package rules: always run its own tests"),
    );
    assert.ok(saw, "the subdirectory's instructions never reached the model");
    // The root file is already in the standing instructions; it is not injected again mid-conversation.
    const injected = JSON.stringify(saw.messages.at(-1));
    assert.ok(!injected.includes("root rules here"), "the root file must not be re-injected");
    await app.reply();
  });

  it("a second file in the same directory does not inject them again", async () => {
    const before = requests.length;
    await app.say("读一下 packages/foo/src/index.ts");
    const later = requests
      .slice(before)
      .filter((request) => JSON.stringify(request.messages.at(-1)).includes("foo package rules"));
    assert.equal(later.length, 0, "the same layer must inject only once per conversation");
    await app.reply();
  });
});
