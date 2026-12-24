import { type ManifestFile, validateEntry, validateUnsignedManifest } from "./manifest.js";
import { submissionDigest } from "./publish.js";
import { sha256Hex } from "./signing.js";
import { submissionChannel } from "./submission-channel.js";
import { checkSubmissionFile } from "./submission-files.js";

export const SUBMISSION_MAX_BYTES = 8 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function invalid(): never {
  throw new Error("Invalid extension submission");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    record(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

/** Reject ambiguous names even on hosts whose own filesystem would accept them. */
function checkName(path: string, directories: Map<string, string>, leaves: Set<string>) {
  if (path.length > 240) invalid();
  const parts = path.split("/");
  let prefix = "";
  for (const part of parts) {
    prefix += prefix ? `/${part}` : part;
    const folded = prefix.toLowerCase();
    if (leaves.has(folded) || (directories.has(folded) && directories.get(folded) !== prefix))
      invalid();
    if (prefix !== path) directories.set(folded, prefix);
  }
  if (directories.has(path.toLowerCase())) invalid();
  leaves.add(path.toLowerCase());
}

/** Decode a self-contained author submission into memory. Integrity is not publisher trust. */
export function decodeSubmission(value: unknown, appVersion?: string) {
  if (
    !fields(value, [
      "schemaVersion",
      "id",
      "version",
      "type",
      "permissions",
      "files",
      "packageDigest",
    ])
  )
    invalid();
  if (
    value.schemaVersion !== 1 ||
    typeof value.packageDigest !== "string" ||
    !HASH.test(value.packageDigest) ||
    !Array.isArray(value.files) ||
    value.files.length < 2 ||
    value.files.length > 201
  )
    invalid();
  const files = new Map<string, Buffer>();
  const descriptors: ManifestFile[] = [];
  const directories = new Map<string, string>();
  const leaves = new Set<string>();
  let previous = "";
  let total = 0;
  for (const file of value.files) {
    if (!fields(file, ["path", "size", "sha256", "base64"])) invalid();
    const { path, size, sha256, base64 } = file;
    if (
      typeof path !== "string" ||
      path <= previous ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > SUBMISSION_MAX_BYTES - total ||
      typeof base64 !== "string" ||
      base64.length !== Math.ceil(size / 3) * 4 ||
      typeof sha256 !== "string" ||
      !HASH.test(sha256)
    )
      invalid();
    checkName(path, directories, leaves);
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length !== size || bytes.toString("base64") !== base64 || sha256Hex(bytes) !== sha256)
      invalid();
    try {
      checkSubmissionFile(path, bytes);
    } catch {
      invalid();
    }
    files.set(path, bytes);
    descriptors.push({ path, size, sha256 });
    previous = path;
    total += size;
  }
  const description = files.get("extension.json");
  if (!description) invalid();
  const source: unknown = JSON.parse(utf8.decode(description));
  if (
    !record(source) ||
    ["signature", "files", "manifestVersion"].some((key) => Object.hasOwn(source, key))
  )
    invalid();
  const checked = validateUnsignedManifest(
    {
      $schema: "https://kaelvik.dev/schemas/extension-manifest.v1.json",
      ...source,
      manifestVersion: 1,
      files: descriptors.filter(({ path }) => path !== "extension.json"),
    },
    appVersion,
  );
  if (!checked.ok) invalid();
  const manifest = checked.value;
  const { id, type, version, permissions } = manifest;
  const channel = submissionChannel(type);
  const owner = id.split(".")[0] ?? "";
  if (
    id !== value.id ||
    type !== value.type ||
    version !== value.version ||
    !Array.isArray(value.permissions) ||
    permissions.length !== value.permissions.length ||
    !permissions.every((p, i) => (value.permissions as unknown[])[i] === p) ||
    owner === "kaelvik" ||
    !/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(owner) ||
    !channel ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
  )
    invalid();
  if (
    submissionDigest({ schemaVersion: 1, id, type, version, permissions, files: descriptors }) !==
    value.packageDigest
  )
    invalid();
  const paths = new Set(manifest.files.map(({ path }) => path));
  if (!paths.has(manifest.entry) || (manifest.icon !== undefined && !paths.has(manifest.icon)))
    invalid();
  const entryText = (files.get(manifest.entry) as Buffer).toString("utf8");
  const content = validateEntry(type, entryText, paths);
  if (!content.ok) invalid();
  return {
    manifest,
    channel,
    files: files as ReadonlyMap<string, Buffer>,
    content: content.value,
    entryText,
    packageDigest: value.packageDigest,
  };
}
