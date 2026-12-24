import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  buildMarket,
  canonicalJson,
  compareVersions,
  readPackageSource,
  sha256Hex,
  submissionChannel,
  validateIndex,
} from "../../packages/extensions/dist/index.js";
import {
  boundedBytes,
  checkBundle,
  cleanTemp,
  ENVELOPE_LIMIT,
  exact,
  expect,
  githubLogin,
  jsonFile,
  readSubmission,
  reserved,
  unpack,
} from "./community-bundle.mjs";

const stable = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;
const accountId = /^[1-9]\d{0,19}$/;
const ENOENT = (e) => e?.code === "ENOENT";
async function exists(path) {
  try {
    return await lstat(path);
  } catch (e) {
    if (ENOENT(e)) return null;
    throw e;
  }
}
async function directory(path) {
  const stat = await lstat(path);
  expect(
    stat.isDirectory() && relative(resolve(path), await realpath(path)) === "",
    "Expected a directory without links",
  );
}
async function ensureDirectory(path) {
  if (!(await exists(path))) {
    try {
      await mkdir(path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  await directory(path);
}

async function policyAt(market) {
  const policy = await jsonFile(join(market, "community", "policy.json"));
  expect(
    exact(policy, ["schemaVersion", "channel", "firstParty"]) &&
      policy.schemaVersion === 1 &&
      ["stable", "integrations", "runtime-v1"].includes(policy.channel),
    "Official market review policy is missing or invalid",
  );
  expect(
    policy.firstParty && typeof policy.firstParty === "object" && !Array.isArray(policy.firstParty),
    "Invalid first-party source allowlist",
  );
  for (const [name, id] of Object.entries(policy.firstParty))
    expect(
      /^[a-z][a-z0-9-]{0,39}$/.test(name) &&
        typeof id === "string" &&
        /^kaelvik\.[a-z0-9-]{1,40}$/.test(id),
      "Invalid first-party namespace",
    );
  expect(
    policy.channel !== "runtime-v1" || Object.keys(policy.firstParty).length === 0,
    "Runtime channel accepts only reviewed community packages",
  );
  return policy;
}

function requireSubmissionChannel(channel, bundle) {
  expect(
    channel !== "integrations" && submissionChannel(bundle.type) === channel,
    "This channel does not accept community submissions of this type",
  );
}

function listedType(channel, type) {
  return channel === "integrations" ? type === "integration" : submissionChannel(type) === channel;
}

function validateDecision(receipt, bundle) {
  const { id, version, packageDigest, type, permissions } = bundle;
  expect(
    exact(receipt, [
      "schemaVersion",
      "decision",
      "publisher",
      "githubId",
      "issue",
      "id",
      "version",
      "packageDigest",
      "type",
      "permissions",
    ]) &&
      receipt.schemaVersion === 1 &&
      receipt.decision === "approved",
    "Missing approval",
  );
  expect(
    typeof receipt.publisher === "string" &&
      githubLogin.test(receipt.publisher) &&
      id.split(".")[0] === receipt.publisher &&
      typeof receipt.githubId === "string" &&
      accountId.test(receipt.githubId) &&
      typeof receipt.issue === "string" &&
      accountId.test(receipt.issue),
    "Verified issue author, account ID and namespace must match",
  );
  expect(
    receipt.id === id &&
      receipt.version === version &&
      receipt.packageDigest === packageDigest &&
      receipt.type === type &&
      canonicalJson(receipt.permissions) === canonicalJson(permissions),
    "Approval does not match reviewed bytes and permissions",
  );
}

async function decisions(market, channel) {
  const root = join(market, "community", "approved");
  const latest = new Map();
  const publishers = new Map();
  if (!(await exists(root))) return { latest, publishers };
  await directory(root);
  for (const id of await readdir(root)) {
    expect(
      /^[a-z0-9][a-z0-9-]{0,39}(?:\.[a-z0-9][a-z0-9-]{0,39}){1,3}$/.test(id) && !reserved(id),
      "Invalid reviewed ID",
    );
    const folder = join(root, id);
    await directory(folder);
    for (const filename of await readdir(folder)) {
      const ext = ".json";
      const version = filename.slice(0, -ext.length);
      expect(filename.endsWith(ext) && stable.test(version), "Invalid approved version");
      const path = join(folder, filename);
      const record = await jsonFile(path, ENVELOPE_LIMIT + 4096);
      expect(exact(record, ["receipt", "bundle"]), "Invalid review record");
      checkBundle(record.bundle);
      requireSubmissionChannel(channel, record.bundle);
      validateDecision(record.receipt, record.bundle);
      const receipt = record.receipt;
      expect(
        receipt.id === id && receipt.version === version,
        "Approval stored under wrong ID or version",
      );
      const owner = publishers.get(receipt.publisher);
      expect(!owner || owner === receipt.githubId, "Publisher account changed");
      publishers.set(receipt.publisher, receipt.githubId);
      if (!latest.has(id) || compareVersions(version, latest.get(id).version) > 0)
        latest.set(id, { version, path });
    }
  }
  return { latest, publishers };
}

async function currentIndex(market, channel) {
  const path = join(market, "index.json");
  if (!(await exists(path))) return [];
  const checked = validateIndex(await jsonFile(path, 2 * 1024 * 1024));
  expect(checked.ok, "Existing market index is invalid");
  expect(
    checked.value.extensions.every((item) => listedType(channel, item.type)),
    "Existing index contains an extension from another channel",
  );
  return checked.value.extensions;
}

/** The two community ledgers share publisher ownership, not package IDs. */
async function siblingOwnership(market, channel, id, publisher, githubId) {
  const sibling =
    channel === "stable"
      ? join(market, "runtime-v1")
      : channel === "runtime-v1" && basename(market) === "runtime-v1"
        ? dirname(market)
        : undefined;
  if (!sibling || !(await exists(join(sibling, "community", "policy.json")))) return;
  const other = await policyAt(sibling);
  expect(
    other.channel === (channel === "stable" ? "runtime-v1" : "stable"),
    "Invalid sibling channel",
  );
  const { latest, publishers } = await decisions(sibling, other.channel);
  expect(
    !latest.has(id) && !(await currentIndex(sibling, other.channel)).some((item) => item.id === id),
    "Extension ID belongs to another publication channel",
  );
  expect(
    !publishers.has(publisher) || publishers.get(publisher) === githubId,
    "Publisher account changed in the other channel",
  );
}

async function locked(market, action) {
  await directory(market);
  const parent = dirname(market);
  const joined =
    basename(market) === "runtime-v1" &&
    (await exists(join(parent, "community", "policy.json"))) &&
    (await policyAt(parent)).channel === "stable" &&
    (await policyAt(market)).channel === "runtime-v1";
  if (joined) await directory(parent);
  const lock = join(joined ? parent : market, ".community-review.lock");
  await writeFile(lock, "Review or build in progress.\n", { flag: "wx" });
  try {
    return await action();
  } finally {
    await rm(lock);
  }
}

export async function approveSubmission(file, market, { digest, author, githubId, issue }) {
  market = resolve(market);
  const bundle = await readSubmission(file);
  const { schemaVersion, id, version, type, permissions, packageDigest } = bundle;
  expect(
    typeof digest === "string" && digest === packageDigest,
    "Supply the exact reviewed digest",
  );
  const receipt = {
    schemaVersion,
    decision: "approved",
    publisher: author,
    githubId,
    issue,
    id,
    version,
    packageDigest,
    type,
    permissions,
  };
  validateDecision(receipt, bundle);
  await cleanTemp((temp) => unpack(bundle, join(temp, "source")));
  return locked(market, async () => {
    const { channel } = await policyAt(market);
    requireSubmissionChannel(channel, bundle);
    await siblingOwnership(market, channel, id, author, githubId);
    const { latest, publishers } = await decisions(market, channel);
    expect(
      !publishers.has(author) || publishers.get(author) === githubId,
      "Publisher account changed",
    );
    const current = (await currentIndex(market, channel)).find((entry) => entry.id === id);
    expect(!current || latest.has(id), "Existing ID has no community ownership record");
    expect(
      !current || compareVersions(version, current.version) > 0,
      "Version already published or older",
    );
    expect(
      !latest.has(id) || compareVersions(version, latest.get(id).version) > 0,
      "Version already approved or older",
    );
    const folder = join(market, "community", "approved");
    await ensureDirectory(folder);
    await ensureDirectory(join(folder, id));
    await writeFile(
      join(folder, id, `${version}.json`),
      `${JSON.stringify({ receipt, bundle })}\n`,
      { flag: "wx" },
    );
    return receipt;
  });
}

async function sourcesForBuild(market, work) {
  const policy = await policyAt(market);
  const firstParty = join(market, "packages");
  if (policy.channel !== "runtime-v1" || (await exists(firstParty))) await directory(firstParty);
  const packages = [];
  const names = (await exists(firstParty)) ? (await readdir(firstParty)).sort() : [];
  expect(
    canonicalJson(names) === canonicalJson(Object.keys(policy.firstParty).sort()),
    "Unreviewed or missing source under packages/",
  );
  for (const name of names) {
    const folder = join(firstParty, name);
    const manifest = await readPackageSource(folder);
    expect(
      manifest.id === policy.firstParty[name] && listedType(policy.channel, manifest.type),
      "First-party package does not match allowlist",
    );
    // Keep the exact reviewed source in our private workspace for the builder's second pass.
    const snapshot = join(work, `first-${name}`);
    await mkdir(snapshot);
    for (const path of ["extension.json", ...manifest.files.map((f) => f.path)]) {
      const bytes = await boundedBytes(join(folder, path), 12 * 1024 * 1024);
      await mkdir(dirname(join(snapshot, path)), { recursive: true });
      await writeFile(join(snapshot, path), bytes, { flag: "wx" });
    }
    expect(
      canonicalJson(await readPackageSource(snapshot)) === canonicalJson(manifest),
      "First-party source changed during review",
    );
    packages.push(snapshot);
  }
  const { latest } = await decisions(market, policy.channel);
  expect(
    policy.channel !== "integrations" || latest.size === 0,
    "Community packages not allowed in this channel",
  );
  for (const { path } of latest.values()) {
    const { receipt, bundle } = await jsonFile(path, ENVELOPE_LIMIT + 4096);
    requireSubmissionChannel(policy.channel, bundle);
    validateDecision(receipt, bundle);
    await siblingOwnership(market, policy.channel, bundle.id, receipt.publisher, receipt.githubId);
    const source = join(work, `approved-${bundle.id}`);
    await unpack(bundle, source);
    packages.push(source);
  }
  expect(packages.length > 0, "No reviewed sources");
  return packages;
}

// Validate in a private tree. A release never rewrites an existing version; index.json switches last.
export async function buildReviewedMarket({ market, name, key, updatedAt }) {
  market = resolve(market);
  return locked(market, () =>
    cleanTemp(async (work) => {
      const packages = await sourcesForBuild(market, work);
      const out = join(work, "signed");
      const index = await buildMarket({ packages, out, name, key, updatedAt });
      const prior = await currentIndex(market, (await policyAt(market)).channel);
      for (const item of prior) {
        const next = index.extensions.find((e) => e.id === item.id);
        expect(
          next && compareVersions(next.version, item.version) >= 0,
          "Refusing to remove or downgrade a published extension",
        );
        expect(
          next.version !== item.version || next.sha256 === item.sha256,
          "A published version cannot be replaced",
        );
      }
      const base = join(market, "extensions");
      await ensureDirectory(base);
      const newVersions = [];
      for (const entry of index.extensions) {
        const target = join(base, entry.id, entry.version);
        await ensureDirectory(dirname(target));
        if (!(await exists(target))) {
          newVersions.push({ entry, target });
          continue;
        }
        await directory(target);
        const manifest = await jsonFile(join(out, entry.manifest), 2 * 1024 * 1024);
        for (const file of [{ path: "manifest.json", sha256: entry.sha256 }, ...manifest.files]) {
          const bytes = await boundedBytes(join(target, file.path), 12 * 1024 * 1024);
          expect(sha256Hex(bytes) === file.sha256, "Existing version bytes differ");
        }
      }
      const stage = await mkdtemp(join(market, ".community-build-"));
      try {
        for (const { entry, target } of newVersions) {
          const staged = join(stage, entry.id);
          await cp(dirname(join(out, entry.manifest)), staged, {
            recursive: true,
            errorOnExist: true,
            force: false,
          });
          await rename(staged, target);
        }
        await writeFile(join(stage, "index.json"), `${JSON.stringify(index, null, 2)}\n`, {
          flag: "wx",
        });
        await rename(join(stage, "index.json"), join(market, "index.json"));
      } finally {
        expect(
          dirname(stage) === market && basename(stage).startsWith(".community-build-"),
          "Unexpected staging directory",
        );
        await rm(stage, { recursive: true, force: true });
      }
      return index;
    }),
  );
}
