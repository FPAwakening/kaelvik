import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const pkg = "kaelvik.horon-context";
const output = (text) =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
  });
const rules = (active) => {
  const rules = {
    aliases: [],
    compose_members: [[2, 1, 1]],
    concepts: [
      [1, "Fixture sensor", "sensor", active ? 1 : 0, "permanent", null, null],
      [2, "Fixture guard", "guard", 0, null, "AND", null],
    ],
    inhibitions: [],
    sensor_hooks: [],
    tool_guards: [[1, 2, "file_write", null, "2026-01-01", null]],
  };
  return JSON.stringify({
    version: createHash("sha256").update(JSON.stringify(rules)).digest("hex"),
    rules,
  });
};

test("Horon sync polls one authorized export, caches masked context, and holds stale rules fail-closed", {
  skip: !!process.env.KAELVIK_E2E_APP,
}, async () => {
  const box = sandbox({ "horon-export.json": output("INITIAL PRIVATE FIXTURE") });
  const file = join(box.workspace, "horon-export.json");
  const model = await startModel((body) => {
    const last = lastOf(body);
    if (last.role === "tool") return { text: "Tool attempt completed." };
    if (last.text.includes("rule-attempt"))
      return {
        calls: [
          {
            name: "file_write",
            arguments: { path: "denied.txt", content: "should never be written" },
          },
        ],
      };
    return { text: "Fixture reply." };
  });
  let app;
  const key = generateSigningKey();
  const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
  const click = async (s) => {
    await app.until(`!!${q(s)}`);
    await app.ev(`${q(s)}.scrollIntoView({block:"center"})`);
    assert.equal(await app.hitAt(q(s)), "self", s);
    await app.click(q(s));
  };
  const manage = async () => {
    await app.open("扩展中心");
    await click('[data-tab="installed"]');
    await click(`[data-id="${pkg}"] .ext-manage`);
  };
  const ipc = (session, action, token) =>
    app.ev(
      `window.kaelvik.horonSync(${JSON.stringify(session)},${JSON.stringify(action)},${JSON.stringify(token)})`,
    );
  const pick = async () => {
    await click("[data-horon-sync-pick]");
    await app.until(`!!${q("[data-horon-sync-consent]")}`);
  };
  const authorize = async () => {
    await click("[data-horon-sync-consent]");
    await click("[data-horon-sync-authorize]");
  };
  try {
    const out = join(box.data, "horon-sync-market");
    const [entry] = (
      await buildMarket({
        packages: [join(import.meta.dirname, "../../../scripts/market/packages", pkg)],
        out,
        name: "Sync fixture",
        key: { id: "test", privateKey: key.privateKey },
      })
    ).extensions;
    app = await launch(
      box,
      model,
      {
        KAELVIK_MARKET_SOURCES: JSON.stringify([
          {
            id: "local",
            name: "Fixture",
            url: pathToFileURL(join(out, "index.json")).href,
            keys: { test: key.publicKey },
          },
        ]),
      },
      { mockHoronSync: true },
    );
    await app.say("Baseline");
    const session = (await app.ev("window.kaelvik.currentSession()")).id;
    assert.equal((await ipc(session, "pick")).state.status, "denied");
    const installed = await app.ev(
      `window.kaelvik.marketInstall("local",${JSON.stringify(pkg)},${JSON.stringify(entry.sha256)})`,
    );
    assert.equal(installed.error, undefined);
    await manage();
    const before = model.requests.length;
    await pick();
    const beforeChange = (await ipc(session, "state")).state;
    writeFileSync(file, output("CHANGED BEFORE AUTHORIZATION"));
    assert.equal((await ipc(session, "authorize", beforeChange.token)).state.status, "stale");
    await pick();
    await authorize();
    await app.until(`!!${q("[data-horon-sync-reference]")}`);
    const original = (await ipc(session, "state")).state;
    const password = "FixtureSyncPassword!123";
    writeFileSync(file, output(`Latest reviewed context. password = "${password}"`));
    await app.until(
      `${q("[data-horon-sync-preview]")}?.innerText.includes("Latest reviewed context.")`,
    );
    const latest = (await ipc(session, "state")).state;
    assert.notEqual(latest.token, original.token);
    assert(!JSON.stringify(latest).includes(password));
    assert.equal((await ipc(session, "reference", original.token)).attachment, undefined);
    assert.equal(model.requests.length, before);
    await app.resize(1280, 820);
    await app.ev(`${q("[data-horon-sync]")}.scrollIntoView({block:"center"})`);
    await app.shot("desktop-28-horon-sync");
    await click("[data-horon-sync-reference]");
    await app.until(`!!${q(".attach-row .pill")}`);
    await app.say("Use my selected reference.");
    assert(JSON.stringify(model.requests.at(-1)).includes("Latest reviewed context"));
    assert(!JSON.stringify(model.requests).includes(password));
    assert(!JSON.stringify(model.requests).includes("INITIAL PRIVATE FIXTURE"));

    await manage();
    writeFileSync(file, rules(false));
    await pick();
    await authorize();
    await app.until(`!!${q("[data-horon-guard-notice]")}`);
    await app.open("会话");
    await app.say("rule-attempt");
    assert(!existsSync(join(box.workspace, "denied.txt")));
    assert.match(JSON.stringify(model.requests.at(-1)), /Horon/);
    writeFileSync(file, rules(true));
    // A replacement which would remove the old refusal must not be adopted silently.
    await app.say("rule-attempt again");
    assert(!existsSync(join(box.workspace, "denied.txt")));
    await manage();
    await app.until(`${q("[data-horon-guard-notice]")}?.innerText.includes("继续拒绝")`);
    await app.ev(`${q("[data-horon-guard-notice]")}.scrollIntoView({block:"center"})`);
    await app.shot("desktop-29-horon-rule-stale");
    await app.ev(`window.kaelvik.marketSetEnabled(${JSON.stringify(pkg)},false)`);
    await app.open("会话");
    await app.say("rule-attempt after disable");
    assert(!existsSync(join(box.workspace, "denied.txt")));
    await app.open("扩展中心");
    await click('[data-tab="installed"]');
    await click("[data-horon-guard-disconnect]");
    await app.until(`!${q("[data-horon-guard-notice]")}`);
    assert.equal((await ipc(session, "state")).state.guard, false);
    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((row) => row.target === pkg + "@1.0.0")
      .map(JSON.stringify)
      .join("\n");
    assert.match(audit, /syncAuthorized/);
    assert.match(audit, /syncDenied/);
    assert.doesNotMatch(
      audit,
      /INITIAL PRIVATE FIXTURE|FixtureSyncPassword|Latest reviewed context|Fixture sensor|horon-export\.json/,
    );
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
