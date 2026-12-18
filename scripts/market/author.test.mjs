import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  generateSigningKey,
  readPackageSource,
  sha256Hex,
  validateManifest,
  verifyManifest,
} from "../../packages/extensions/dist/index.js";

const read = (path) => readFileSync(path, "utf8");

function workspace(t) {
  const temp = resolve(tmpdir());
  const root = mkdtempSync(join(temp, "kaelvik-author-"));
  t.after(() => {
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^kaelvik-author-/);
    rmSync(root, { recursive: true, force: true });
  });
  const market = join(root, "my market");
  const folder = join(market, "packages", "acme.notes");

  // Never use a real signing key, profile, or market from the caller's environment.
  function run(args, { fail = false, env = {}, script = "author.mjs" } = {}) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, script), ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        KAELVIK_MARKET_KEY_FILE: join(root, "nonexistent.key"),
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        ...env,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, fail ? (script === "publish.mjs" ? 2 : 1) : 0, result.stderr);
    return result.stdout + result.stderr;
  }
  return { root, market, folder, run };
}

test("from a new folder to a verified rehearsal without a release key or persistent state", async (t) => {
  const { run, root, market, folder } = workspace(t);
  run(["init", folder, "--name", "Meeting notes", "--author", "Acme"]);
  const entry = join(folder, "SKILL.md");
  assert.match(read(entry), /name: notes/);
  const source = await readPackageSource(folder);
  assert.equal(source.author.name, "Acme");
  assert.deepEqual(source.permissions, ["agent.skill"]);
  assert.equal(validateManifest(source).ok, false, "an unsigned source must not be installable");

  writeFileSync(entry, "My revised instructions.");
  run(["init", folder], { fail: true });
  const check = run(["check", folder]);
  assert.match(check, /acme.notes@1.0.0/);
  assert.match(check, /Meeting notes/);
  assert.match(run(["preview", folder]), /My revised instructions/);
  assert.equal(read(entry), "My revised instructions.");
  assert.deepEqual(readdirSync(folder).sort(), ["SKILL.md", "extension.json"]);
  assert.deepEqual(readdirSync(market), ["packages"]);
  assert.deepEqual(readdirSync(root), ["my market"]);
});

test("all three declarative templates are loadable, but not a reserved runtime", (t) => {
  const { run, root } = workspace(t);
  for (const type of ["skill", "theme", "hero-card"]) {
    run(["init", type, "--type", type]);
    assert.ok(run(["preview", type]).includes(`local.${type}@1.0.0`));
  }
  run(["init", "mcp", "--type", "mcp"], { fail: true });
  run(["init", "invalid", "--id", "../bad"], { fail: true });
  assert.deepEqual(readdirSync(root).sort(), ["hero-card", "skill", "theme"]);
});

test("source errors block check, preview and build before any market output", (t) => {
  const { run, root, market, folder } = workspace(t);
  run(["init", folder]);
  const json = join(folder, "extension.json");
  const source = JSON.parse(read(json));
  for (const patch of [
    { signature: {} },
    { permissions: ["agent.mcp"] },
    { entry: "skill.md" },
    { entry: "../SKILL.md" },
  ]) {
    writeFileSync(json, JSON.stringify({ ...source, ...patch }));
    run(["check", folder], { fail: true });
  }
  // Well-formed sources may target a future desktop. A real install must catch this.
  writeFileSync(json, JSON.stringify({ ...source, engines: { kaelvik: ">=999.0.0" } }));
  run(["check", folder]);
  assert.match(run(["preview", folder], { fail: true }), /999\.0\.0/);
  writeFileSync(json, JSON.stringify(source));
  writeFileSync(join(folder, "SKILL.md"), "   \n");
  for (const command of ["check", "preview"]) {
    assert.match(run([command, folder], { fail: true }), /SKILL.md/);
  }
  const env = { KAELVIK_MARKET_KEY: generateSigningKey().privateKey };
  run(["publish", market, "--key-id", "acme"], { env, fail: true });
  assert.deepEqual(readdirSync(market), ["packages"]);
  assert.deepEqual(readdirSync(root), ["my market"]);
});

test("local signed build matches legacy publisher; no official impersonation or private key output", (t) => {
  const { run, root, folder, market } = workspace(t);
  run(["init", folder]);
  const key = generateSigningKey();
  const env = { KAELVIK_MARKET_KEY: key.privateKey };
  const reserved = run(["publish", market], { env, fail: true });
  assert.match(reserved, /reserved/);
  assert.ok(!reserved.includes(key.privateKey));
  assert.ok(!existsSync(join(market, "index.json")));
  const args = [market, "--key-id", "acme", "--name", "Test Market"];
  const inside = run(["publish", ...args], {
    env: { KAELVIK_MARKET_KEY_FILE: join(folder, "extension.json") },
    fail: true,
  });
  assert.match(inside, /outside the market checkout/);
  const output = run(["publish", ...args], { env });
  assert.ok(output.includes(sha256Hex(Buffer.from(key.publicKey, "hex"))));
  assert.ok(!output.includes(key.privateKey));
  assert.equal(read(join(market, "keys", "acme.pub")).trim(), key.publicKey);
  const index = JSON.parse(read(join(market, "index.json")));
  const text = read(join(market, index.extensions[0].manifest));
  assert.equal(index.extensions[0].sha256, sha256Hex(text));
  assert.equal(verifyManifest(JSON.parse(text), { acme: key.publicKey }), undefined);
  const path = join(root, "throwaway.key");
  writeFileSync(path, key.privateKey, { mode: 0o600 });
  const legacy = run(args, { env: { KAELVIK_MARKET_KEY_FILE: path }, script: "publish.mjs" });
  assert.match(legacy, /Local signed build only/);
  assert.ok(!legacy.includes(key.privateKey));
  assert.equal(read(join(market, index.extensions[0].manifest)), text);

  run(["init", join(market, "packages", "duplicate"), "--id", "acme.notes"]);
  run(["publish", ...args], { env, fail: true });
  assert.equal(read(join(market, index.extensions[0].manifest)), text);
});

test("the bundled order reconciliation Skill rehearses without external services", (t) => {
  const { run } = workspace(t);
  const folder = join(import.meta.dirname, "packages", "kaelvik.skill-order-reconcile");
  assert.match(run(["preview", folder]), /name: order-reconcile/);
});
