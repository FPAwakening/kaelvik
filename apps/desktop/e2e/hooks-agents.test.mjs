import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("hooks and named specialists", () => {
  let box;
  let model;
  let app;
  const requests = [];
  before(async () => {
    box = sandbox({
      "a.txt": "one\n",
      ".kaelvik/agents/reviewer.md":
        "---\ndescription: 评审改动\n---\nYou review code. Report what is wrong, nothing else.",
    });
    // The person's hooks live in the data directory, which the agent cannot write.
    const veto = join(box.data, "veto.cjs");
    writeFileSync(
      veto,
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);if(i.tool==="shell_run"){console.error("no commands today");process.exit(1)}process.exit(0)})`,
    );
    const promptHook = join(box.data, "prompt.cjs");
    writeFileSync(
      promptHook,
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);if((i.prompt||"").includes("违禁")){console.error("policy wording");process.exit(1)}console.log("context from the prompt hook");process.exit(0)})`,
    );
    writeFileSync(
      join(box.data, "hooks.json"),
      JSON.stringify({
        hooks: [
          { event: "before_tool", command: `node "${veto}"` },
          { event: "prompt", command: `node "${promptHook}"` },
        ],
      }),
    );
    model = await startModel((body) => {
      requests.push(body);
      const last = lastOf(body);
      const system = body.messages?.[0];
      if (system?.role === "system" && system.content?.includes("You review code")) {
        return { text: "报告：没问题。" };
      }
      if (last.role === "tool") {
        if (JSON.stringify(last).includes("no commands today")) {
          return { text: "命令被钩子拦下了。" };
        }
        return { text: "专家报告：没问题。" };
      }
      if (last.text.includes("评审")) {
        return {
          calls: [{ name: "subagent", arguments: { agent: "reviewer", task: "看看 a.txt" } }],
        };
      }
      if (last.text.includes("执行")) {
        return { calls: [{ name: "shell_run", arguments: { command: "echo hi" } }] };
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

  it("activates the named specialist on exact use and brings back its report", async () => {
    await app.say("帮我评审一下 a.txt");
    const offered = requests[0].tools.map((tool) => tool.function.name);
    assert.ok(!offered.includes("subagent"), "subagent starts deferred");
    assert.ok(offered.includes("tool_search"), JSON.stringify(offered));
    const followup = requests.find(
      (request) =>
        request.messages.at(-1)?.role === "tool" &&
        JSON.stringify(request.messages.at(-1)).includes("报告：没问题"),
    );
    assert.ok(followup, "the specialist report came back");
    assert.ok(followup.tools.some((tool) => tool.function.name === "subagent"));
    assert.match(await app.reply(), /专家报告：没问题。/);
  });

  it("a before_tool hook vetoes the call and the agent is told", async () => {
    await app.say("执行 echo hi");
    const refused = requests.find((request) =>
      JSON.stringify(request).includes("no commands today"),
    );
    assert.ok(refused, "the hook's refusal never reached the model");
    assert.match(await app.reply(), /命令被钩子拦下了。/);
  });

  it("a prompt hook's stdout joins the submission as marked context", async () => {
    await app.say("随便说点什么");
    const carried = requests.find((request) =>
      JSON.stringify(request).includes("context from the prompt hook"),
    );
    assert.ok(carried, "the prompt hook's stdout never reached the model");
    const inside = JSON.stringify(carried.messages);
    assert.ok(inside.includes("<hook-context>"), "the context is marked off from the typed text");
    await app.reply();
  });

  it("a prompt hook that fails refuses the submission before any model call", async () => {
    const before = requests.length;
    await app.say("违禁内容");
    await app.until(
      `(document.querySelector(".thread")?.textContent ?? "").includes("policy wording")`,
    );
    assert.equal(requests.length, before, "a refused prompt must not reach the model");
  });
});
