import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ExtensionManager,
  generateSigningKey,
  previewPackageSource,
  readPackageSource,
  resolveSources,
  sha256Hex,
  validateManifest,
  verifyManifest,
} from "../../packages/extensions/dist/index.js";

const read = (path) => readFileSync(path, "utf8");

test("runtime submissions select only the versioned runtime catalog", (t) => {
  const { run, root } = workspace(t);
  for (const type of ["mcp", "hook", "subagent", "sop"]) {
    run(["init", type, "--type", type, "--id", `acme.${type}`]);
    const path = join(root, `${type}.submission.json`);
    assert.match(run(["submit", type, path]), /Catalog: runtime-v1/);
    assert.equal(JSON.parse(read(path)).type, type);
    assert.equal(JSON.parse(read(path)).channel, undefined);
  }
});

test("submit prepares an inspectable unsigned attachment and never replaces a previous submission", (t) => {
  const { run, root, folder } = workspace(t);
  run(["init", folder]);
  const destination = join(root, "notes.submission.json");
  const info = run(["submit", folder, destination]);
  assert.match(info, /No files were uploaded/);
  assert.match(info, /Catalog: stable/);
  const bundle = JSON.parse(read(destination));
  assert.equal(bundle.id, "acme.notes");
  assert.deepEqual(bundle.permissions, ["agent.skill"]);
  assert.equal(bundle.signature, undefined);
  assert.match(bundle.packageDigest, /^[a-f0-9]{64}$/);
  for (const f of bundle.files) {
    const bytes = Buffer.from(f.base64, "base64");
    assert.equal(sha256Hex(bytes), f.sha256);
    assert.deepEqual(readFileSync(join(folder, f.path)), bytes);
  }
  run(["submit", folder, destination], { fail: true });
  assert.equal(JSON.parse(read(destination)).packageDigest, bundle.packageDigest);
  writeFileSync(join(folder, "SKILL.md"), "Changed public instructions.");
  const next = join(root, "next.submission.json");
  run(["submit", folder, next]);
  assert.notEqual(JSON.parse(read(next)).packageDigest, bundle.packageDigest);
});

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

test("all seven declarative templates are loadable, but not arbitrary code", (t) => {
  const { run, root } = workspace(t);
  for (const type of ["skill", "theme", "hero-card", "mcp", "hook", "subagent", "sop"]) {
    run(["init", type, "--type", type]);
    assert.ok(run(["preview", type]).includes(`local.${type}@1.0.0`));
  }
  run(["init", "script", "--type", "script"], { fail: true });
  run(["init", "invalid", "--id", "../bad"], { fail: true });
  assert.deepEqual(readdirSync(root).sort(), [
    "hero-card",
    "hook",
    "mcp",
    "skill",
    "sop",
    "subagent",
    "theme",
  ]);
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

test("first-time publisher creates an independent identity once and a clean client verifies its build", async (t) => {
  const { root, market, folder, run } = workspace(t);
  run(["init", folder]);
  for (const id of ["kaelvik-official-2026", "cirqua-official-2026", "nul", "../key"]) {
    run(["keygen", id], { fail: true });
  }
  assert.ok(!existsSync(join(root, ".kaelvik")));
  const first = run(["keygen", "acme-1"]);
  const secret = read(join(root, ".kaelvik", "market-keys", "acme-1.key")).trim();
  const again = run(["keygen", "acme-1"], { fail: true });
  assert.equal(read(join(root, ".kaelvik", "market-keys", "acme-1.key")).trim(), secret);
  const output = run(["publish", market, "--author-key", "acme-1"], {
    env: { KAELVIK_MARKET_KEY: "ignored" },
  });
  const key = read(join(market, "keys", "acme-1.pub")).trim();
  assert.ok(first.includes(key));
  for (const text of [
    first,
    again,
    output,
    read(join(market, "index.json")),
    read(join(market, "extensions", "acme.notes", "1.0.0", "manifest.json")),
  ]) {
    assert.ok(!text.includes(secret));
  }
  const source = {
    id: "acme",
    name: "Acme",
    url: pathToFileURL(join(market, "index.json")).href,
    keys: { "acme-1": key },
  };
  const manager = new ExtensionManager({
    dir: join(root, "consumer"),
    appVersion: "0.0.0",
    rules: () => resolveSources({ environment: [source] }),
  });
  const index = JSON.parse(read(join(market, "index.json")));
  assert.equal(
    (await manager.install("acme", "acme.notes", index.extensions[0].sha256)).status,
    "active",
  );
  assert.equal((await manager.active("skill"))[0].manifest.id, "acme.notes");
});

test("source previews show only checked entry text, file names and per-type permissions", async (t) => {
  const { run, folder, market } = workspace(t);
  run(["init", folder]);
  writeFileSync(join(folder, "SKILL.md"), "a".repeat(5000));
  const preview = await previewPackageSource(folder, "1.0.0");
  assert.deepEqual(preview.files, ["SKILL.md"]);
  assert.equal(preview.text, "a".repeat(4000));
  assert.equal(preview.truncated, true);
  assert.deepEqual(preview.permissions, ["agent.skill"]);
  assert.deepEqual(readdirSync(market), ["packages"]);
  const manifestPath = join(folder, "extension.json");
  const manifest = JSON.parse(read(manifestPath));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, engines: { kaelvik: ">=9.0.0" } }));
  await assert.rejects(previewPackageSource(folder, "1.0.0"), /9\.0\.0/);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(folder, "example.key"), "not a key");
  await assert.rejects(previewPackageSource(folder, "1.0.0"), /private key/);
});
