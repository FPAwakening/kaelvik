import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("commands, skills, search and the organization's address", () => {
  let box;
  let model;
  let app;
  let search;
  const searches = [];
  before(async () => {
    box = sandbox({
      "a.txt": "one\n",
      ".kaelvik/commands/fix.md":
        "---\ndescription: 修一个问题\n---\nFix issue $ARGUMENTS and run the tests.",
      ".kaelvik/skills/release/SKILL.md":
        "---\ndescription: How to cut a release here.\n---\n1. Bump the version.\n2. Tag it.",
    });
    // A search service of one's own, as SearXNG answers.
    search = createServer((request, response) => {
      searches.push(request.url);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          results: [
            { title: "Release notes", url: "https://docs.example/r", content: "What changed" },
          ],
        }),
      );
    });
    await new Promise((resolve) => search.listen(0, "127.0.0.1", resolve));
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") return { text: "看过了。" };
      if (last.text.includes("搜")) {
        return { calls: [{ name: "web_search", arguments: { query: "release notes" } }] };
      }
      if (last.text.includes("发布")) {
        return { calls: [{ name: "skill", arguments: { name: "release" } }] };
      }
      return { text: "好的。" };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    await new Promise((resolve) => search.close(resolve));
    box?.dispose();
  });
  const card = (text) =>
    `[...document.querySelectorAll(".settings .card.model")].find((c) => c.innerText.includes(${JSON.stringify(text)}))`;
  const save = async () => {
    await app.ev(`document.querySelector(".settings .actions.save .btn.primary").click()`);
    await app.sleep(900);
    return app.ev(
      `document.querySelector(".settings .actions.save").innerText.replace(/\\s+/g, " ")`,
    );
  };
  /** What the last tool call gave back to the model. */
  const toolResult = () => model.requests.at(-1).messages.at(-1).content;

  it("suggests a command while it is being typed, and sends its prompt with the arguments filled in", async () => {
    await app.setValue(`document.querySelector(".composer textarea")`, "/f", "HTMLTextAreaElement");
    await app.until(`!!document.querySelector(".suggest button")`);
    assert.equal(
      await app.ev(`document.querySelector(".suggest").innerText.replace(/\\s+/g, " ")`),
      "/fix 修一个问题",
    );
    await app.say("/fix #42");
    assert.equal(model.requests.at(-1).messages.at(-1).content, "Fix issue #42 and run the tests.");
  });

  it("tells the agent which skills there are, and hands one over when it asks", async () => {
    const system = model.requests.at(-1).messages[0].content;
    assert.match(system, /# Skills[\s\S]*- release: How to cut a release here\./);
    assert.equal(system.includes("Bump the version"), false);
    await app.say("准备发布");
    assert.equal(
      toolResult(),
      '<skill name="release" source="project">\n1. Bump the version.\n2. Tag it.\n</skill>',
    );
  });

  it("previews a skill locally without executing, installing or saving the draft", async () => {
    const calls = model.requests.length;
    await app.open("设置");
    const demo = 'document.querySelector(".skill-demo")';
    const panel = 'document.querySelector(".skill-source")';
    await app.until(`!!${demo}`);
    await app.setValue('document.querySelector(".settings-filter")', "技能");
    await app.ev(`${demo}.scrollIntoView({ block: "center" })`);
    await app.click(demo);
    await app.until(`${panel}?.open && !!${panel}.querySelector(".skill-preview")`);
    const preview = `${panel}.querySelector(".skill-preview")`;
    const submit = `${panel}.querySelector(".skill-export")`;
    assert.match(await app.ev(`${preview}.textContent`), /local\.meeting-notes/);
    assert.match(await app.ev(`${preview}.textContent`), /agent\.skill/);
    await app.ev(`${panel}.scrollIntoView({ block: "center" })`);
    await app.until(`!${submit}.disabled`);
    assert.equal(await app.hitAt(submit), "self");
    await app.shot("skill-source");
    const body = 'document.querySelector(".ext-group textarea")';
    await app.setValue(body, "", "HTMLTextAreaElement");
    await app.until(`${submit}.disabled && !${preview}`);
    const literal = "<button>example</button>";
    await app.setValue(body, literal, "HTMLTextAreaElement");
    await app.until(`!!${preview} && !${submit}.disabled`);
    assert.equal(await app.ev(`${preview}.querySelector("pre").textContent`), literal);
    assert.equal(await app.ev(`!!${preview}.querySelector("button")`), false);
    assert.equal(
      await app.ev('window.kaelvik.exportSkillSource({ name: "../invalid" }).then(r => r.status)'),
      "error",
    );
    assert.equal(model.requests.length, calls);
    assert.equal(existsSync(join(box.workspace, ".kaelvik/skills/meeting-notes")), false);
    await app.ev(`${panel}.parentElement.querySelector(".actions .btn:not(.primary)").click()`);
    await app.setValue('document.querySelector(".settings-filter")', "");
    await app.open("会话");
  });

  it("offers web search only once a service is set up, then searches through it", async () => {
    const offered = () => model.requests.at(-1).tools.map((tool) => tool.function.name);
    assert.equal(offered().includes("web_search"), false);
    await app.open("设置");
    await app.until(`!!${card("搜索服务")}`);
    await app.pick(
      `${card("搜索服务")}.querySelector('.pick > button[aria-label="搜索服务"]')`,
      "SearXNG（自建）",
    );
    await app.sleep(200);
    await app.setValue(
      `${card("搜索服务")}.querySelector("input")`,
      `http://127.0.0.1:${search.address().port}`,
    );
    assert.equal(await save(), "保存 已保存。");
    await app.open("会话");
    await app.say("搜一下说明");
    assert.equal(offered().includes("web_search"), true);
    assert.match(
      toolResult(),
      /1\. Release notes\n {3}https:\/\/docs\.example\/r\n {3}What changed/,
    );
    assert.deepEqual(searches, ["/search?q=release%20notes&format=json"]);
  });

  it("refuses a malformed organization key, and saves a good one for the next start", async () => {
    await app.open("设置");
    // The manual form sits behind the wizard, folded away.
    await app.ev(`document.querySelector(".settings details.manual").open = true`);
    await app.setValue(`${card("服务地址")}.querySelectorAll("input")[0]`, "http://127.0.0.1:9");
    await app.setValue(`${card("服务地址")}.querySelectorAll("input")[1]`, "not-a-key");
    assert.match(await save(), /策略公钥应该是 64 位十六进制字符/);
    // Nothing of the refused pair was kept.
    const kept = join(box.data, "server.json");
    assert.equal(existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")).url : "", "");
    await app.setValue(`${card("服务地址")}.querySelectorAll("input")[1]`, "ab".repeat(32));
    assert.match(await save(), /已保存。 组织设置在重启后生效。 立即重启/);
    assert.deepEqual(JSON.parse(readFileSync(kept, "utf8")), {
      url: "http://127.0.0.1:9",
      policyKey: "ab".repeat(32),
    });
    // Not yet in force: signing in is not offered until the app has been started again.
    assert.equal(await app.ev(`!!document.querySelector(".account")`), false);
  });

  it("answers to that organization after a restart", async () => {
    await app.close();
    app = await launch(box, model);
    await app.until(`!!document.querySelector(".account")`);
    assert.match(await app.ev(`document.querySelector(".account").innerText`), /登录/);
    await app.open("设置");
    await app.until(`!!document.querySelector(".settings details.manual")`);
    await app.ev(`document.querySelector(".settings details.manual").open = true`);
    await app.until(`!!${card("服务地址")}`);
    assert.equal(
      await app.ev(`${card("服务地址")}.querySelectorAll("input")[0].value`),
      "http://127.0.0.1:9",
    );
    // The search service chosen before the restart is still there.
    assert.match(
      await app.ev(`document.querySelector('.pick > button[aria-label="搜索服务"]').textContent`),
      /SearXNG/,
    );
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
