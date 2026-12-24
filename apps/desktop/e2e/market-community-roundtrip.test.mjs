import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const authorCli = new URL("../../../scripts/market/author.mjs", import.meta.url);
const reviewCli = new URL("../../../scripts/market/community.mjs", import.meta.url);

function run(cli, args, { error, signingKey } = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("KAELVIK_")),
  );
  if (signingKey) env.KAELVIK_MARKET_KEY = signingKey;
  const result = spawnSync(process.execPath, [fileURLToPath(cli), ...args], {
    encoding: "utf8",
    env,
  });
  if (error) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
  return result.stdout;
}

function json(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

async function serve(root) {
  const reads = new Map();
  const server = createServer((request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, "http://local").pathname);
      const file = resolve(root, `.${path}`);
      assert.ok(file.startsWith(root + sep));
      const bytes = readFileSync(file);
      reads.set(path, (reads.get(path) ?? 0) + 1);
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    reads: (path) => reads.get(path) ?? 0,
    async waitForRead(path, before) {
      const deadline = Date.now() + 10_000;
      while ((reads.get(path) ?? 0) <= before && Date.now() < deadline) await delay(20);
      assert.ok((reads.get(path) ?? 0) > before, `Catalog was not fetched again: ${path}`);
    },
    close: () => new Promise((done) => server.close(done)),
  };
}

test("a community author's reviewed bytes reach a clean desktop and stay subject to trust and runtime controls", async (t) => {
  const author = sandbox({}, { fresh: true });
  const consumer = sandbox({ "keep.txt": "This sample must not be removed." }, { fresh: true });
  const work = author.workspace;
  const market = join(work, "market");
  const stable = join(market, "stable");
  const runtime = join(market, "runtime-v1");
  const key = generateSigningKey();
  const fingerprint = createHash("sha256").update(Buffer.from(key.publicKey, "hex")).digest("hex");
  const skill = "sample-author.meeting-summary";
  const hook = "sample-author.review-removal";
  const skillDir = join(work, skill);
  const hookDir = join(work, hook);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const approve = (file, channel, digest, issue = "1", opts = {}) =>
    run(
      reviewCli,
      [
        "approve",
        file,
        channel,
        "--digest",
        digest,
        "--author",
        "sample-author",
        "--github-id",
        "100",
        "--issue",
        issue,
      ],
      opts,
    );
  const publish = (channel, options = {}) =>
    run(authorCli, ["publish", channel, "--key-id", "test-review"], {
      signingKey: key.privateKey,
      ...options,
    });
  const exportBundle = (dir, name) => {
    const file = join(work, name);
    assert.match(run(authorCli, ["check", dir]), /Source valid/);
    assert.match(run(authorCli, ["preview", dir]), /Local rehearsal passed/);
    const summary = run(authorCli, ["submit", dir, file]);
    const bundle = read(file);
    assert.ok(summary.includes(bundle.packageDigest));
    const inspected = JSON.parse(
      run(reviewCli, ["inspect", file, "--extract", join(work, `${name}.reviewed`)]),
    );
    assert.equal(inspected.packageDigest, bundle.packageDigest);
    return { file, bundle };
  };
  let app;
  let model;
  let server;
  try {
    for (const channel of [stable, runtime]) {
      mkdirSync(join(channel, "community"), { recursive: true });
      mkdirSync(join(channel, "packages"));
      json(join(channel, "community", "policy.json"), {
        schemaVersion: 1,
        channel: channel === stable ? "stable" : "runtime-v1",
        firstParty: {},
      });
    }
    run(authorCli, [
      "init",
      skillDir,
      "--id",
      skill,
      "--type",
      "skill",
      "--name",
      "Meeting summary",
    ]);
    run(authorCli, ["init", hookDir, "--id", hook, "--type", "hook", "--name", "Review removal"]);
    const firstText = `${readFileSync(join(skillDir, "SKILL.md"), "utf8")}\nVERSION ONE\n\r\n`;
    writeFileSync(join(skillDir, "SKILL.md"), firstText);
    const first = exportBundle(skillDir, "skill-v1.json");
    const guard = exportBundle(hookDir, "hook-v1.json");
    t.diagnostic(
      `Reviewed stable ${first.bundle.id}@${first.bundle.version}: ${first.bundle.packageDigest}`,
    );
    t.diagnostic(
      `Reviewed runtime ${guard.bundle.id}@${guard.bundle.version}: ${guard.bundle.packageDigest}`,
    );
    assert.equal(readFileSync(join(work, "skill-v1.json.reviewed", "SKILL.md"), "utf8"), firstText);
    assert.deepEqual(first.bundle.permissions, ["agent.skill"]);
    assert.deepEqual(guard.bundle.permissions, ["agent.hook"]);
    publish(stable, { error: /No reviewed sources/ });
    approve(first.file, stable, "0".repeat(64), "1", { error: /digest/i });
    approve(guard.file, stable, guard.bundle.packageDigest, "2", { error: /channel/ });
    const invalid = join(work, "invalid.json");
    json(invalid, { ...first.bundle, permissions: ["agent.hook"] });
    approve(invalid, stable, first.bundle.packageDigest, "1", {
      error: /Invalid extension submission/i,
    });
    json(invalid, {
      ...first.bundle,
      files: first.bundle.files.map((f, i) => (i ? f : { ...f, base64: "AA==" })),
    });
    approve(invalid, stable, first.bundle.packageDigest, "1", {
      error: /Invalid extension submission/i,
    });
    approve(first.file, stable, first.bundle.packageDigest);
    approve(guard.file, runtime, guard.bundle.packageDigest, "2");
    writeFileSync(join(skillDir, "SKILL.md"), "Unreviewed text");
    publish(stable);
    publish(runtime);
    server = await serve(market);
    const runtimeSource = {
      id: "runtime",
      name: "Reviewed runtime",
      url: `${server.url}/runtime-v1/index.json`,
      keys: { "test-review": key.publicKey },
    };
    const env = { KAELVIK_MARKET_SOURCES: JSON.stringify([runtimeSource]) };
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "user" && last.text.startsWith("load-skill")) {
        return { calls: [{ name: "skill", arguments: { name: "meeting-summary" } }] };
      }
      if (last.role === "user" && last.text === "review-removal") {
        return { calls: [{ name: "file_delete", arguments: { path: "keep.txt" } }] };
      }
      return { text: "Completed sample." };
    });
    app = await launch(consumer, model, env);
    const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
    const click = async (selector) => {
      const el = q(selector);
      await app.until(`!!${el} && !${el}.matches(":disabled")`);
      await app.ev(`${el}.scrollIntoView({block:"center"})`);
      await app.click(el);
    };
    const state = () => app.ev("window.kaelvik.marketState()");
    const card = (id) => `.ext-card[data-id="${id}"]`;
    const installed = async (id) => (await state()).installed.find((entry) => entry.id === id);
    const browse = () => click(".market-tabs button:first-child");
    const sources = () => click(".market-tabs button:last-child");
    const openMarket = () => app.open("扩展中心");
    const refreshCatalog = async () => {
      const button = ".market .wrap > .row > button.btn.end";
      const path = "/stable/index.json";
      await app.until(`!!${q(button)} && !${q(button)}.disabled`);
      const before = server.reads(path);
      await click(button);
      await server.waitForRead(path, before);
      await app.until(`!${q(button)}.disabled && !!${q(card(skill))}`);
    };
    const expectActiveVersion = async (id, version) => {
      // A failed installation is a result, not a long timeout waiting for an
      // unrelated success banner (which may also be left over from another package).
      await app.until(
        `!!${q(".market-banner.deny")} || window.kaelvik.marketState().then(s => s.installed.some(i => i.id === ${JSON.stringify(id)} && i.status === "active" && i.version === ${JSON.stringify(version)}))`,
      );
      const problem = await app.ev(`${q(".market-banner.deny")}?.textContent ?? ""`);
      assert.equal(problem, "");
      const current = await installed(id);
      assert.equal(current?.status, "active");
      assert.equal(current?.version, version);
      await app.until(`!!${q(".market-banner.ok")}`);
    };
    const activate = async (id) => {
      await click(`${card(id)} .btn.primary`);
      await expectActiveVersion(id, "1.0.0");
    };
    const loadSkill = async (prompt, expected, opposite) => {
      await app.open("会话");
      await app.say(prompt);
      const request = model.requests.at(-1);
      const content = lastOf(request).text;
      assert.match(content, expected);
      assert.doesNotMatch(content, opposite);
    };
    await openMarket();
    assert.deepEqual((await state()).installed, []);
    await sources();
    await app.setValue(q('.market-add input[aria-label="市场源名称"]'), "Reviewed skills");
    await app.setValue(
      q('.market-add input[aria-label="市场源地址"]'),
      `${server.url}/stable/index.json`,
    );
    await click(".market-add button[type=submit]");
    await app.until(`!!${q(".market-edit")}`);
    await browse();
    await click(`${card(skill)} .btn.primary`);
    await app.until(`!!${q(".market-banner.deny")}`);
    assert.deepEqual((await state()).installed, []);
    await sources();
    await click(".market-edit");
    await click(".market-add-key");
    await app.setValue(q(".market-key-id"), "test-review");
    await app.setValue(q(".market-public-key"), key.publicKey);
    await click(".market-add button[type=submit]");
    await app.until(`!!${q(".market-trust")}`);
    assert.equal(await app.ev(`${q(".market-fingerprint")}.textContent`), fingerprint);
    assert.equal(await app.ev(`${q(".market-trust .primary")}.disabled`), true);
    await app.shot("community-roundtrip-trust");
    await click(".market-trust input");
    await click(".market-trust .primary");
    await app.until(
      `window.kaelvik.marketState().then(s => s.sources.some(x => x.url === "${server.url}/stable/index.json" && x.signers.some(k => k.fingerprint === "${fingerprint}")))`,
    );
    // Persisted trust alone does not mean the renderer has finished refreshing.
    await browse();
    await refreshCatalog();
    // A trusted key is necessary but not sufficient: altered package bytes are never installed.
    const indexPath = join(stable, "index.json");
    const originalIndex = readFileSync(indexPath);
    const listing = read(indexPath);
    const manifestPath = join(stable, listing.extensions[0].manifest);
    const originalManifest = readFileSync(manifestPath);
    const corrupted = read(manifestPath);
    corrupted.signature.value = "0".repeat(128);
    json(manifestPath, corrupted);
    listing.extensions[0].sha256 = createHash("sha256")
      .update(readFileSync(manifestPath))
      .digest("hex");
    json(indexPath, listing);
    const rejectInstall = async (expectedError) => {
      const catalog = await app.ev("window.kaelvik.marketCatalog()");
      const item = catalog.items.find((entry) => entry.id === skill);
      assert.ok(item);
      const result = await app.ev(
        `window.kaelvik.marketInstall(${JSON.stringify(item.source.id)},${JSON.stringify(skill)},${JSON.stringify(item.sha256)})`,
      );
      assert.match(result.error ?? "", expectedError, JSON.stringify(result));
      assert.deepEqual((await state()).installed, []);
    };
    await rejectInstall(/签名校验失败/);
    // Deliberately show the altered index in the renderer before restoring it.
    // The unchanged card must not install a different digest after the restore.
    await refreshCatalog();
    writeFileSync(manifestPath, originalManifest);
    writeFileSync(indexPath, originalIndex);
    await click(`${card(skill)} .btn.primary`);
    await app.until(`!!${q(".market-banner.deny")}`);
    assert.match(
      await app.ev(`${q(".market-banner.deny")}.textContent`),
      /扩展包在浏览后已更新，请刷新市场并重新核对/,
    );
    assert.deepEqual((await state()).installed, []);
    // Reconcile the actual UI listing with restored, reviewed bytes.
    await refreshCatalog();
    const signedSkillPath = join(stable, "extensions", skill, "1.0.0", "SKILL.md");
    const originalSkill = readFileSync(signedSkillPath);
    writeFileSync(signedSkillPath, Buffer.alloc(originalSkill.length, 88));
    await rejectInstall(/文件 SKILL\.md 的哈希与签名清单不一致/);
    writeFileSync(signedSkillPath, originalSkill);
    await refreshCatalog();
    await activate(skill);
    await activate(hook);
    await app.shot("community-roundtrip-installed");
    await loadSkill("load-skill-one", /VERSION ONE/, /Unreviewed text/);
    await app.say("review-removal");
    assert.match(lastOf(model.requests.at(-1)).text, /sample-author\.review-removal/);
    assert.equal(
      readFileSync(join(consumer.workspace, "keep.txt"), "utf8"),
      "This sample must not be removed.",
    );
    await app.shot("community-roundtrip-guard");

    json(join(skillDir, "extension.json"), {
      ...read(join(skillDir, "extension.json")),
      version: "1.1.0",
    });
    writeFileSync(join(skillDir, "SKILL.md"), firstText.replace("VERSION ONE", "VERSION TWO"));
    const next = exportBundle(skillDir, "skill-v2.json");
    approve(next.file, stable, next.bundle.packageDigest, "3");
    publish(stable);
    await openMarket();
    await app.until(`${q(card(skill))}?.textContent.includes("v1.1.0")`);
    await click('.market-tabs [data-tab="updates"]');
    await click(`${card(skill)} .btn.primary`);
    await expectActiveVersion(skill, "1.1.0");
    assert.equal((await installed(skill)).previousVersion, "1.0.0");
    await loadSkill("load-skill-two", /VERSION TWO/, /VERSION ONE/);
    await openMarket();
    await browse();
    await click(`${card(skill)} .market-rollback`);
    await expectActiveVersion(skill, "1.0.0");
    const rolledBackCard = await app.ev(`${q(card(skill))}.textContent`);
    assert.match(rolledBackCard, /已安装\s*v1\.0\.0\s*·\s*目录\s*v1\.1\.0/);
    await app.shot("community-roundtrip-rollback");
    await loadSkill("load-skill-rollback", /VERSION ONE/, /VERSION TWO/);

    await openMarket();
    await sources();
    await click(".market-edit");
    await click(".market-drop-key");
    await click(".market-add button[type=submit]");
    await app.until(`!!${q(".market-trust .warn")}`);
    await click(".market-trust .primary");
    await app.until(
      `window.kaelvik.marketState().then(s => s.sources.some(x => x.url === "${server.url}/stable/index.json" && x.signers.length === 0))`,
    );
    assert.equal((await installed(skill)).status, "blocked");
    await app.shot("community-roundtrip-revoked");
    await app.close();
    app = await launch(consumer, model, env);
    assert.equal((await installed(skill)).status, "blocked");
    await app.open("会话");
    await app.say("After revocation");
    assert.doesNotMatch(model.requests.at(-1).messages[0].content, /- meeting-summary:/);
  } finally {
    await app?.close();
    await model?.close();
    await server?.close();
    consumer.dispose();
    author.dispose();
  }
});
