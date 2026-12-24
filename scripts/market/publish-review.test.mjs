import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { generateSigningKey, verifyManifest } from "../../packages/extensions/dist/index.js";
import { approveSubmission, prepareSubmission } from "./community.mjs";

test("the normal publish command uses the checkout review policy before signing", async (t) => {
  const temp = await realpath(tmpdir());
  const market = await mkdtemp(join(temp, "kaelvik-publish-review-"));
  t.after(async () => {
    assert.equal(dirname(await realpath(market)), temp);
    assert.ok(basename(market).startsWith("kaelvik-publish-review-"));
    await rm(market, { recursive: true, force: true });
  });
  const key = generateSigningKey();
  const run = () =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, "publish.mjs"), market, "--key-id", "test-only"],
      {
        env: { ...process.env, KAELVIK_MARKET_KEY: key.privateKey, KAELVIK_MARKET_KEY_FILE: "" },
        encoding: "utf8",
      },
    );
  const sources = join(market, "packages");
  const own = join(sources, "order-reconcile");
  await mkdir(sources);
  await cp(join(import.meta.dirname, "packages", "kaelvik.skill-order-reconcile"), own, {
    recursive: true,
  });
  const policyDir = join(market, "community");
  await mkdir(policyDir);
  await writeFile(
    join(policyDir, "policy.json"),
    JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      firstParty: { "order-reconcile": "kaelvik.skill-order-reconcile" },
    }),
  );
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  const indexFile = join(market, "index.json");
  const before = await readFile(indexFile, "utf8");
  const [item] = JSON.parse(before).extensions;
  const bytes = await readFile(join(market, item.manifest), "utf8");
  assert.equal(verifyManifest(JSON.parse(bytes), { "test-only": key.publicKey }), undefined);
  await mkdir(join(sources, "unreviewed"));
  const stopped = run();
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /Unreviewed|allowlist/i);
  assert.equal(await readFile(indexFile, "utf8"), before);
  assert.equal(await readFile(join(market, item.manifest), "utf8"), bytes);
});

test("the normal publisher honors an initially empty runtime review channel", async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "kaelvik-runtime-review-"));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    assert.ok(basename(root).startsWith("kaelvik-runtime-review-"));
    await rm(root, { recursive: true, force: true });
  });
  const market = join(root, "runtime-v1");
  const source = join(root, "source");
  await mkdir(join(market, "community"), { recursive: true });
  await mkdir(source);
  await writeFile(
    join(market, "community", "policy.json"),
    '{"schemaVersion":1,"channel":"runtime-v1","firstParty":{}}',
  );
  const key = generateSigningKey();
  const run = () =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, "publish.mjs"), market, "--key-id", "test-only"],
      {
        env: { ...process.env, KAELVIK_MARKET_KEY: key.privateKey, KAELVIK_MARKET_KEY_FILE: "" },
        encoding: "utf8",
      },
    );
  assert.notEqual(run().status, 0);
  await writeFile(
    join(source, "extension.json"),
    JSON.stringify({
      id: "octocat.guard",
      name: "Guard",
      version: "1.0.0",
      type: "hook",
      description: "Guard",
      author: { name: "Octo" },
      entry: "hook.json",
      engines: { kaelvik: ">=0.0.0" },
      permissions: ["agent.hook"],
    }),
  );
  await writeFile(
    join(source, "hook.json"),
    '{"event":"before_tool","tools":["file_delete"],"effect":"deny","reason":"Review"}',
  );
  const artifact = join(root, "submission.json");
  const bundle = await prepareSubmission(source, artifact);
  await approveSubmission(artifact, market, {
    digest: bundle.packageDigest,
    author: "octocat",
    githubId: "12",
    issue: "34",
  });
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  const before = await readFile(join(market, "index.json"), "utf8");
  const [entry] = JSON.parse(before).extensions;
  assert.equal(entry.type, "hook");
  const bytes = JSON.parse(await readFile(join(market, entry.manifest), "utf8"));
  assert.equal(verifyManifest(bytes, { "test-only": key.publicKey }), undefined);
  await mkdir(join(market, "packages"));
  await mkdir(join(market, "packages", "unreviewed"));
  assert.notEqual(run().status, 0);
  assert.equal(await readFile(join(market, "index.json"), "utf8"), before);
});
