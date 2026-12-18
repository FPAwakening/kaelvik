import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("commands left running", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({
      "server.js": "console.log('listening on 4000'); setInterval(() => {}, 1000);",
    });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") {
        if (last.text.startsWith("Started in the background as job 1")) {
          return { calls: [{ name: "shell_output", arguments: { job: 1, wait_seconds: 2 } }] };
        }
        return { text: `看到了：${last.text.slice(0, 60)}` };
      }
      if (last.text.includes("启动")) {
        return {
          calls: [
            { name: "shell_run", arguments: { command: "node server.js", background: true } },
          ],
        };
      }
      if (last.text.includes("停掉"))
        return { calls: [{ name: "shell_stop", arguments: { job: 1 } }] };
      return { text: "好的。" };
    });
    app = await launch(box, model);
    await app.setApproval("ask");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });
  const jobs = () =>
    app
      .ev(
        `JSON.stringify([...document.querySelectorAll(".tool.job")].map((job) => job.innerText.replace(/\\s+/g, " ")))`,
      )
      .then(JSON.parse);

  it("asks before leaving a command running, then lets the agent carry on and read its output", async () => {
    await app.say("启动服务", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(await app.card(), /node server\.js/);
    await app.answer(true);
    await app.settle();
    assert.match(await app.reply(), /看到了：job 1 is running[\s\S]*listening on 4000/);
  });

  it("shows the running command in the terminal panel", async () => {
    await app.ev(`document.querySelector(".standing, #panel-toggle")?.click()`);
    await app.ev(
      `[...document.querySelectorAll(".tabs button")].find((b) => b.textContent.includes("终端")).click()`,
    );
    await app.until(`document.querySelectorAll(".tool.job").length === 1`);
    assert.deepEqual(await jobs(), ["后台 node server.js 查看输出 停止"]);
    // Its output can be followed without taking it from the agent.
    await app.ev(
      `[...document.querySelectorAll(".tool.job button")].find((b) => b.textContent === "查看输出").click()`,
    );
    await app.until(
      `(document.querySelector(".job-out")?.innerText ?? "").includes("listening on 4000")`,
    );
    await app.shot("v03-job-output");
    await app.ev(
      `[...document.querySelectorAll(".tool.job button")].find((b) => b.textContent === "收起输出")?.click()`,
    );
  });

  it("keeps the conversation alive in the background while its command runs", async () => {
    await app.ev(`document.querySelector(".new-task-btn").click()`);
    await app.until(`!!document.querySelector(".switcher")`);
    await app.ev(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("当前")).click()`,
    );
    await app.until(`document.querySelectorAll(".thread .msg").length === 0`);
    await app.until(
      `[...document.querySelectorAll(".item.session .tag")].some((tag) => tag.textContent === "后台命令")`,
    );
    await app.ev(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes("启动服务")).click()`,
    );
    await app.until(`document.querySelectorAll(".thread .msg").length > 0`);
    await app.ev(
      `[...document.querySelectorAll(".tabs button")].find((b) => b.textContent.includes("终端")).click()`,
    );
    await app.until(`document.querySelectorAll(".tool.job").length === 1`);
  });

  it("stops it when the agent says so", async () => {
    await app.say("停掉服务");
    assert.match(await app.reply(), /看到了：Job 1 stopped/);
    await app.until(`document.querySelectorAll(".tool.job").length === 0`);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
