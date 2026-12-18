import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// How many security cores this app's data directory has running (not on Windows: no `ps`).
const coresFor = (data) => {
  if (process.platform === "win32") return undefined;
  const out = execSync("ps -eo args").toString();
  return out.split("\n").filter((line) => line.includes("kaelvik-core") && line.includes(data))
    .length;
};

describe("several projects under rapid clicking", () => {
  let box;
  let other;
  let third;
  let model;
  let app;
  const memory = () => JSON.parse(readFileSync(join(box.data, "workspace.json"), "utf8"));
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    other = join(box.data, "..", "project-b");
    third = join(box.data, "..", "project-c");
    mkdirSync(other);
    mkdirSync(third);
    writeFileSync(
      join(box.data, "workspace.json"),
      JSON.stringify({ path: box.workspace, recent: [box.workspace, other, third] }),
    );
    model = await startModel(() => ({ text: "好的" }));
    app = await launch(box, model);
    await app.until(`document.querySelectorAll(".item.project").length === 3`);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("keeps every project and its cores when new conversations are started at once", async () => {
    const shortest = await app.ev(`(async () => {
      let shortest = 99;
      for (let i = 0; i < 20; i++) {
        const [, a, , b] = await Promise.all([
          window.kaelvik.newSession(), window.kaelvik.recentProjects(),
          window.kaelvik.newSession(), window.kaelvik.recentProjects(),
        ]);
        shortest = Math.min(shortest, a.length, b.length);
      }
      return shortest;
    })()`);
    assert.equal(shortest, 3);
    await app.sleep(500);
    assert.equal(memory().recent.length, 3);
    const cores = coresFor(box.data);
    if (cores !== undefined) assert.equal(cores, 2);
  });

  it("opens projects clicked in quick succession one after another, ending on the last", async () => {
    await app.ev(`Promise.all([
      window.kaelvik.openProject(${JSON.stringify(other)}),
      window.kaelvik.openProject(${JSON.stringify(third)}),
      window.kaelvik.openProject(${JSON.stringify(box.workspace)}),
      window.kaelvik.openProject(${JSON.stringify(third)}),
    ])`);
    assert.equal(await app.ev(`window.kaelvik.info().then((i) => i.workspace)`), third);
    await app.sleep(500);
    assert.deepEqual(new Set(memory().recent), new Set([box.workspace, other, third]));
    const cores = coresFor(box.data);
    if (cores !== undefined) assert.equal(cores, 2);
  });
});
