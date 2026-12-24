import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// The interface language is the person's choice and takes effect at once,
// without a restart; what is not translated yet stays as it was.
describe("the interface language", () => {
  let box;
  let model;
  let app;
  const nav = () =>
    app.ev(
      `[...document.querySelectorAll(".nav button span:not(.count)")].map((s) => s.textContent)`,
    );
  const pick = async (label) => {
    await app.ev(
      `[...document.querySelectorAll(".pop.on .opt")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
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

  it("starts in Chinese and changes as soon as another is picked", async () => {
    assert.deepEqual(await nav(), [
      "工作台",
      "会话",
      "多模型会议",
      "群聊",
      "扩展中心",
      "定时任务",
      "用量洞察",
      "设置",
    ]);
    await app.ev(`document.querySelector('.bar .icon-btn').click()`);
    await app.until(`!!document.querySelector(".pop.on")`);
    await pick("English");
    assert.deepEqual(await nav(), [
      "Home",
      "Session",
      "Model meetings",
      "Groups",
      "Extensions",
      "Scheduled tasks",
      "Insights",
      "Settings",
    ]);
    assert.equal(await app.ev(`document.documentElement.lang`), "en");
    await pick("日本語");
    assert.deepEqual(await nav(), [
      "ホーム",
      "セッション",
      "マルチモデル会議",
      "グループチャット",
      "拡張機能",
      "スケジュール",
      "インサイト",
      "設定",
    ]);
    await pick("한국어");
    assert.deepEqual(await nav(), [
      "홈",
      "세션",
      "다중 모델 회의",
      "그룹 채팅",
      "확장 마켓",
      "예약 작업",
      "인사이트",
      "설정",
    ]);
  });

  it("keeps the choice when the app is started again", async () => {
    await pick("English");
    await app.close();
    app = await launch(box, model);
    assert.deepEqual(await nav(), [
      "Home",
      "Session",
      "Model meetings",
      "Groups",
      "Extensions",
      "Scheduled tasks",
      "Insights",
      "Settings",
    ]);
  });
});
