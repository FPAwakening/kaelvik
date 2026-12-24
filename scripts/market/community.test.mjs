import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  defaultFetcher,
  ExtensionManager,
  generateSigningKey,
  resolveSources,
  verifyManifest,
} from "../../packages/extensions/dist/index.js";
import { approveSubmission, buildReviewedMarket, prepareSubmission } from "./community.mjs";

async function setup(t, channel = "stable") {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, "kaelvik-review-test-"));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^kaelvik-review-test-/);
    await rm(root, { recursive: true, force: true });
  });
  const market = join(root, "market");
  const source = join(root, "source");
  await mkdir(source);
  await mkdir(join(market, "community"), { recursive: true });
  await mkdir(join(market, "packages"));
  const official = channel === "integrations" ? { magpie: "kaelvik.magpie" } : {};
  await writeFile(
    join(market, "community", "policy.json"),
    JSON.stringify({ schemaVersion: 1, channel, firstParty: official }),
  );
  const key = generateSigningKey();
  const build = () =>
    buildReviewedMarket({
      market,
      name: "Offline",
      key: { id: "test-only", privateKey: key.privateKey },
      updatedAt: "2026-01-01",
    });
  const sourceSpec = {
    id: "offline",
    name: "Offline",
    url: pathToFileURL(join(market, "index.json")).href,
    keys: { "test-only": key.publicKey },
  };
  const manager = new ExtensionManager({
    dir: join(root, "clean-client"),
    appVersion: "1.0.0",
    rules: () => resolveSources({ environment: [sourceSpec] }),
    fetch: (url, limit) => {
      assert.ok(
        url.startsWith(new URL(".", sourceSpec.url).href),
        "offline test made a network request",
      );
      return defaultFetcher(url, limit);
    },
  });
  const updated = async (version = "1.0.0") => {
    await writeFile(
      join(source, "extension.json"),
      JSON.stringify({
        id: "octocat.notes",
        name: "Notes",
        version,
        type: "skill",
        description: "Summarize notes",
        author: { name: "Octo" },
        entry: "SKILL.md",
        engines: { kaelvik: ">=0.0.0" },
        permissions: ["agent.skill"],
      }),
    );
    await writeFile(join(source, "SKILL.md"), "Extract the action items.\n");
  };
  const submission = join(root, "submission.json");
  const approve = (file, digest, override = {}) =>
    approveSubmission(file, market, {
      digest,
      author: "octocat",
      githubId: "12",
      issue: "34",
      ...override,
    });
  return { root, market, source, key, build, manager, updated, submission, approve };
}

test("author artifact, inspected bytes, maintainer approval, offline signing and clean consumer install", async (t) => {
  const { root, market, source, key, build, manager, updated, submission, approve } =
    await setup(t);
  await updated();
  const bundle = await prepareSubmission(source, submission);
  const inspect = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "community.mjs"),
      "inspect",
      submission,
      "--extract",
      join(root, "examined"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).packageDigest, bundle.packageDigest);
  assert.equal(
    await readFile(join(root, "examined", "SKILL.md"), "utf8"),
    "Extract the action items.\n",
  );
  await assert.rejects(build, /No reviewed sources/);
  await assert.rejects(() => approve(submission, "0".repeat(64)), /digest/);
  await assert.rejects(
    () => approve(submission, bundle.packageDigest, { author: "other" }),
    /namespace/,
  );
  assert.equal((await approve(submission, bundle.packageDigest)).decision, "approved");
  await assert.rejects(() => approve(submission, bundle.packageDigest), /already approved/);
  await writeFile(join(source, "SKILL.md"), "Unreviewed local edits");
  const [entry] = (await build()).extensions;
  const manifest = JSON.parse(await readFile(join(market, entry.manifest), "utf8"));
  assert.equal(verifyManifest(manifest, { "test-only": key.publicKey }), undefined);
  assert.equal((await manager.install("offline", entry.id, entry.sha256)).status, "active");
  const [active] = await manager.active("skill");
  assert.equal(active.content, "Extract the action items.\n");
  await build();
  assert.deepEqual(await readdir(join(market, "extensions", entry.id)), ["1.0.0"]);
  await updated("1.0.1");
  const next = join(root, "next.json");
  const second = await prepareSubmission(source, next);
  await assert.rejects(
    () => approve(next, second.packageDigest, { githubId: "13" }),
    /Publisher account/,
  );
  await approve(next, second.packageDigest);
  const [upgraded] = (await build()).extensions;
  assert.equal(upgraded.version, "1.0.1");
  assert.deepEqual((await readdir(join(market, "extensions", entry.id))).sort(), [
    "1.0.0",
    "1.0.1",
  ]);
});

test("declines unsupported input and mixing unapproved source into the signer", async (t) => {
  const { root, market, source, build, updated, submission, approve } = await setup(t);
  await updated();
  const bundle = await prepareSubmission(source, submission);
  await assert.rejects(() => prepareSubmission(source, submission), /EEXIST/);
  await assert.rejects(() => prepareSubmission(source, join(source, "nested.json")), /outside/);
  const changed = join(root, "changed.json");
  const approvalPath = join(market, "community", "approved", bundle.id, `${bundle.version}.json`);
  const receipt = await approve(submission, bundle.packageDigest);
  const before = await build();
  for (const edit of [
    { ...bundle, files: bundle.files.map((f, i) => (i === 0 ? { ...f, base64: "AA==" } : f)) },
    {
      ...bundle,
      files: bundle.files.map((f, i) => (i === 0 ? { ...f, path: "../outside.md" } : f)),
    },
    { ...bundle, files: bundle.files.map((f, i) => (i === 0 ? { ...f, path: "NUL.md" } : f)) },
    { ...bundle, packageDigest: "0".repeat(64) },
    { ...bundle, id: "kaelvik.notes" },
    { ...bundle, permissions: ["agent.mcp"] },
  ]) {
    await writeFile(changed, JSON.stringify(edit));
    await assert.rejects(() => approve(changed, edit.packageDigest));
  }
  await writeFile(
    approvalPath,
    JSON.stringify({ receipt: { ...receipt, issue: "not an issue" }, bundle }),
  );
  await assert.rejects(build, /Verified issue/);
  assert.deepEqual(JSON.parse(await readFile(join(market, "index.json"), "utf8")), before);
  await writeFile(approvalPath, JSON.stringify({ receipt, bundle }));
  await mkdir(join(market, "packages", "not-reviewed"));
  await assert.rejects(build, /Unreviewed/);
  assert.deepEqual(JSON.parse(await readFile(join(market, "index.json"), "utf8")), before);
});

test("the dedicated integration channel signs its named first-party package, never a community approval", async (t) => {
  const { market, source, build, updated, submission, approve } = await setup(t, "integrations");
  const dir = join(market, "packages", "magpie");
  await mkdir(dir);
  await writeFile(
    join(dir, "extension.json"),
    JSON.stringify({
      id: "kaelvik.magpie",
      name: "Magpie",
      version: "1.0.0",
      type: "integration",
      description: "Local integration",
      author: { name: "Kaelvik" },
      entry: "integration.json",
      engines: { kaelvik: ">=0.0.0" },
      permissions: ["integration.magpie"],
    }),
  );
  await writeFile(join(dir, "integration.json"), '{"adapter":"magpie"}');
  assert.equal((await build()).extensions[0].id, "kaelvik.magpie");
  await updated();
  const bundle = await prepareSubmission(source, submission);
  await assert.rejects(() => approve(submission, bundle.packageDigest), /does not accept/);
  await writeFile(join(dir, "integration.json"), '{ "adapter":"magpie" }');
  await assert.rejects(build, /cannot be replaced/);
});

test("runtime community approval and local signing stay separate from stable", async (t) => {
  const { root, market, key, build, updated, source, submission, approve } = await setup(t);
  await updated();
  const original = await prepareSubmission(source, submission);
  await approve(submission, original.packageDigest);
  await build();
  const stableBytes = await readFile(join(market, "index.json"));

  const runtime = join(market, "runtime-v1");
  await mkdir(join(runtime, "community"), { recursive: true });
  await writeFile(
    join(runtime, "community", "policy.json"),
    JSON.stringify({ schemaVersion: 1, channel: "runtime-v1", firstParty: {} }),
  );
  const sign = () =>
    buildReviewedMarket({
      market: runtime,
      name: "Runtime preview",
      key: { id: "test-only", privateKey: key.privateKey },
      updatedAt: "2026-01-01",
    });
  const author = { author: "octocat", githubId: "12", issue: "35" };
  await assert.rejects(
    () => approveSubmission(submission, runtime, { ...author, digest: original.packageDigest }),
    /does not accept/,
  );
  await assert.rejects(sign, /No reviewed sources/);
  const specs = [
    ["mcp", "agent.mcp", { serverId: "configured", tools: ["search"] }],
    [
      "hook",
      "agent.hook",
      { event: "before_tool", tools: ["file_delete"], effect: "deny", reason: "Review" },
    ],
    ["sop", "agent.procedure", { procedureId: "fix-defect" }],
    [
      "subagent",
      "agent.subagent",
      { name: "inspect", description: "Inspect", instructions: "Read", tools: ["file_read"] },
    ],
  ];
  for (const [type, permission, content] of specs) {
    const dir = join(root, type);
    await mkdir(dir);
    const descriptor = {
      id: `octocat.${type}`,
      name: type,
      version: "1.0.0",
      type,
      description: type,
      author: { name: "Octo" },
      entry: "runtime.json",
      engines: { kaelvik: ">=0.0.0" },
      permissions: [permission],
    };
    await writeFile(join(dir, "extension.json"), JSON.stringify(descriptor));
    await writeFile(join(dir, "runtime.json"), JSON.stringify(content));
    const artifact = join(root, `${type}.json`);
    const bundle = await prepareSubmission(dir, artifact);
    await assert.rejects(() => approve(artifact, bundle.packageDigest), /does not accept/);
    await assert.rejects(
      () =>
        approveSubmission(artifact, runtime, {
          ...author,
          githubId: "99",
          digest: bundle.packageDigest,
        }),
      /Publisher account changed/,
    );
    await approveSubmission(artifact, runtime, { ...author, digest: bundle.packageDigest });
  }
  const reviewed = await sign();
  assert.equal(reviewed.extensions.length, specs.length);
  assert.deepEqual(await readFile(join(market, "index.json")), stableBytes);
  const preview = {
    id: "runtime-preview",
    name: "Runtime preview",
    url: pathToFileURL(join(runtime, "index.json")).href,
    keys: { "test-only": key.publicKey },
  };
  const clean = new ExtensionManager({
    dir: join(root, "new-preview-client"),
    appVersion: "1.0.0",
    rules: () => resolveSources({ environment: [preview] }),
    fetch: (url, limit) => {
      assert.ok(url.startsWith(new URL(".", preview.url).href));
      return defaultFetcher(url, limit);
    },
  });
  for (const entry of reviewed.extensions) {
    assert.equal((await clean.install(preview.id, entry.id, entry.sha256)).status, "active");
    assert.deepEqual(
      (await clean.active(entry.type))[0].content,
      specs.find(([type]) => type === entry.type)[2],
    );
  }
  const stableRecord = await readFile(
    join(market, "community", "approved", original.id, "1.0.0.json"),
  );
  await mkdir(join(runtime, "community", "approved", original.id));
  await writeFile(join(runtime, "community", "approved", original.id, "1.0.0.json"), stableRecord);
  await assert.rejects(sign, /does not accept/);
  assert.deepEqual(JSON.parse(await readFile(join(runtime, "index.json"), "utf8")), reviewed);
  assert.deepEqual(await readFile(join(market, "index.json")), stableBytes);
});

test("maximum-size submission round trips through approver and signer; one more byte fails closed", async (t) => {
  const { source, build, updated, submission, approve, root } = await setup(t);
  await updated();
  const descriptor = await readFile(join(source, "extension.json"));
  const n = 8 * 1024 * 1024 - descriptor.length;
  await writeFile(join(source, "SKILL.md"), "a".repeat(n));
  const bundle = await prepareSubmission(source, submission);
  await approve(submission, bundle.packageDigest);
  assert.equal((await build()).extensions[0].size, n);
  await writeFile(join(source, "SKILL.md"), "a".repeat(n + 1));
  await assert.rejects(
    () => prepareSubmission(source, join(root, "oversize.json")),
    /MiB|large|limit/i,
  );
});
