import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildMarket,
  generateSigningKey,
  writeSamplePackages,
} from "../../../packages/extensions/dist/index.js";
import { launch, sandbox, startModel } from "./harness.mjs";

test("authors can draft, export, check and find distribution without installing or uploading", async () => {
  const box = sandbox({});
  let model;
  let app;
  try {
    const key = generateSigningKey();
    const { hero, theme } = await writeSamplePackages(join(box.workspace, "samples"));
    const out = join(box.workspace, "market");
    await buildMarket({
      packages: [hero, theme],
      out,
      name: "Local",
      key: { id: "sample", privateKey: key.privateKey },
    });
    const source = {
      id: "local",
      name: "Local",
      url: pathToFileURL(join(out, "index.json")).href,
      keys: { sample: key.publicKey },
    };
    model = await startModel(() => {
      throw new Error("Authoring does not need a model");
    });
    app = await launch(
      box,
      model,
      { KAELVIK_MARKET_SOURCES: JSON.stringify([source]) },
      { mockMarketAuthor: true },
    );
    const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
    const click = async (selector) => {
      const el = q(selector);
      await app.until(`!!${el}`);
      await app.ev(`${el}.scrollIntoView({block:"center"})`);
      await app.click(el);
    };
    await app.open("扩展中心");
    await app.until('document.querySelectorAll(".ext-card").length >= 2');
    await app.shot("desktop-15-extensions");
    await click('.market-tabs [data-tab="author"]');
    await app.until(`!!${q(".market-author")}`);
    const original = await app.ev(
      "window.kaelvik.marketState().then(s => s.installed.map(i => i.id))",
    );
    await app.shot("desktop-19-market-author");
    assert.match(await app.ev(`${q(".market-author")}.innerText`), /官方市场投稿/);
    await app.resize(640, 480);
    await click(".market-author .card:first-child > button");
    const field = q(".market-author-draft textarea");
    const exportButton = q(".market-author .skill-export");
    await app.setValue(field, "", "HTMLTextAreaElement");
    await app.until(`${exportButton}.disabled`);
    await app.setValue(
      field,
      "List only confirmed decisions. <b>plain text</b>",
      "HTMLTextAreaElement",
    );
    await app.until(`!${exportButton}.disabled`);
    await click('.market-tabs [data-tab="sources"]');
    await click('.market-tabs [data-tab="author"]');
    assert.match(await app.ev(`${field}.value`), /confirmed decisions/);
    assert.equal(
      await app.ev(`${q(".market-author .skill-preview pre")}.textContent`),
      "List only confirmed decisions. <b>plain text</b>",
    );
    assert.equal(await app.ev(`!!${q(".market-author .skill-preview pre b")}`), false);
    await click(".market-author-steps summary");
    await app.setValue(q(".market-author select"), "theme", "HTMLSelectElement");
    assert.match(
      await app.ev(`${q(".market-author-steps pre")}.textContent`),
      /init my-market\/packages\/acme.palette --type theme/,
    );
    if (!process.env.KAELVIK_E2E_APP) {
      await click(".market-author .skill-export");
      await app.until(`!!${q(".market-author .skill-author [role=status]")}`);
      const entry = join(box.workspace, "local.meeting-notes", "SKILL.md");
      assert.match(readFileSync(entry, "utf8"), /List only confirmed decisions/);
      await click(".market-author .btn.primary");
      await app.until(`!!${q(".market-author .market-banner.ok")}`);
      assert.match(
        await app.ev(`${q(".market-author .market-banner.ok")}.textContent`),
        /local.meeting-notes@1.0.0/,
      );
      const originalText = readFileSync(entry, "utf8");
      writeFileSync(entry, "");
      await click(".market-author .btn.primary");
      await app.until(`!!${q(".market-author [role=alert]")}`);
      assert.equal(
        await app.ev(`!!${q(".market-author > .card:nth-child(2) .market-banner.ok")}`),
        false,
      );
      writeFileSync(entry, originalText);
      await click(".sub-pick");
      await app.until(`!!${q(".sub-digest")}`);
      assert.equal(await app.ev(`${q(".sub-save")}.disabled`), true);
      writeFileSync(entry, "Updated just after preview.");
      await click(".market-submission input");
      await click(".sub-save");
      await app.until(`!!${q(".market-submission [role=alert]")}`);
      assert.equal(existsSync(join(box.workspace, "notes.submission.json")), false);
      writeFileSync(entry, originalText);
      await click(".sub-pick");
      await app.until(`!!${q(".sub-digest")}`);
      await click(".market-submission input");
      await click(".sub-save");
      await app.until(`!!${q(".sub-form")}`);
      const bundle = JSON.parse(readFileSync(join(box.workspace, "notes.submission.json"), "utf8"));
      assert.equal(bundle.packageDigest, await app.ev(`${q(".sub-digest")}.textContent`));
      assert.deepEqual(bundle.files.map((f) => f.path).sort(), ["SKILL.md", "extension.json"]);
      assert.equal(
        Buffer.from(bundle.files.find((f) => f.path === "SKILL.md").base64, "base64").toString(),
        originalText,
      );
      assert.match(
        await app.ev(`${q(".sub-form")}.href`),
        /^https:\/\/github\.com\/FPAwakening\/kaelvik-market\/issues\/new\?template=extension-submission\.yml$/,
      );
      await app.resize(1280, 820);
      await app.ev(`${q(".market-submission")}.scrollIntoView({block:"center"})`);
      await app.shot("desktop-23-community-submission");
      assert.match(await app.ev(`${q(".sub-channel")}.innerText`), /stable/);
      const runtime = join(box.workspace, "acme.review-removal");
      mkdirSync(runtime);
      writeFileSync(
        join(runtime, "extension.json"),
        JSON.stringify({
          id: "acme.review-removal",
          name: "Review removals",
          version: "1.0.0",
          type: "hook",
          description: "Request a separate review before removing files.",
          author: { name: "Acme" },
          engines: { kaelvik: ">=0.0.0" },
          permissions: ["agent.hook"],
          entry: "hook.json",
        }),
      );
      writeFileSync(
        join(runtime, "hook.json"),
        JSON.stringify({
          event: "before_tool",
          tools: ["file_delete"],
          effect: "deny",
          reason: "Review file removal separately.",
        }),
      );
      await click(".sub-pick");
      await app.until(`${q(".sub-channel")}?.textContent.includes("runtime-v1")`);
      assert.equal(await app.ev(`!!${q(".sub-form")}`), false);
      await click(".market-submission input");
      await click(".sub-save");
      await app.until(`!!${q(".sub-form")}`);
      const hook = JSON.parse(
        readFileSync(join(box.workspace, "review-removal.submission.json"), "utf8"),
      );
      assert.deepEqual(hook.permissions, ["agent.hook"]);
      assert.equal(hook.packageDigest, await app.ev(`${q(".sub-digest")}.textContent`));
      await app.ev(`${q(".market-submission")}.scrollIntoView({block:"center"})`);
      await app.shot("desktop-23b-runtime-submission");
    }
    assert.deepEqual(
      await app.ev("window.kaelvik.marketState().then(s => s.installed.map(i => i.id))"),
      original,
    );
    assert.equal(existsSync(join(box.workspace, ".kaelvik/skills/meeting-notes")), false);
    assert.equal(model.requests.length, 0);
  } finally {
    await app?.close();
    await model?.close();
    box.dispose();
  }
});
