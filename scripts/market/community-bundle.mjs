import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as extensions from "../../packages/extensions/dist/index.js";

const { decodeSubmission, SUBMISSION_MAX_BYTES } = extensions;
export const ENVELOPE_LIMIT = Math.ceil(SUBMISSION_MAX_BYTES / 3) * 4 + 1024 * 1024;
const safeSegment =
  /^(?!\.{1,2}$)(?!.*\.$)(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[a-z0-9_][a-z0-9_.-]{0,127}$/i;
const validPath = (path) =>
  typeof path === "string" &&
  path.length <= 240 &&
  path.split("/").length <= 5 &&
  path.split("/").every((part) => safeSegment.test(part)) &&
  /\.(?:md|json|png|webp|jpe?g)$/i.test(path) &&
  !/(?:^|\/)(?:manifest\.json|package(?:-lock)?\.json)$/i.test(path);

export function expect(condition, problem) {
  if (!condition) throw new Error(problem);
}

export function exact(value, fields) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

export async function boundedBytes(path, limit) {
  path = resolve(path);
  const stat = await lstat(path);
  expect(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= limit &&
      relative(path, await realpath(path)) === "",
    "Expected a bounded regular local file without links",
  );
  const handle = await open(path, "r");
  try {
    const current = await handle.stat();
    expect(
      current.isFile() &&
        current.nlink === 1 &&
        current.size === stat.size &&
        current.dev === stat.dev &&
        current.ino === stat.ino,
      "File changed before reading",
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    expect(read === stat.size, "File changed while reading");
    return bytes.subarray(0, read);
  } finally {
    await handle.close();
  }
}

export async function jsonFile(path, limit = 32 * 1024) {
  return JSON.parse((await boundedBytes(path, limit)).toString("utf8"));
}

export async function cleanTemp(action) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "kaelvik-review-"));
  try {
    return await action(root);
  } finally {
    expect(
      dirname(root) === temp && basename(root).startsWith("kaelvik-review-"),
      "Unexpected workspace",
    );
    await rm(root, { recursive: true, force: true });
  }
}

export function projection(bundle) {
  const { schemaVersion, id, version, type, permissions } = bundle;
  return {
    schemaVersion,
    id,
    version,
    type,
    permissions,
    files: bundle.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
  };
}

export const reserved = (id) => id.split(".")[0] === "kaelvik";
export const githubLogin = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
export function checkBundle(bundle) {
  return decodeSubmission(bundle);
}

export async function unpack(bundle, dir) {
  const checked = checkBundle(bundle);
  await mkdir(dir);
  for (const [name, bytes] of checked.files) {
    expect(validPath(name), "Unsafe extraction path");
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: "wx" });
  }
  const exported = await extensions.createSubmission(dir);
  expect(
    exported.packageDigest === bundle.packageDigest,
    "Submission does not describe its source manifest",
  );
}

export async function readSubmission(path) {
  const bundle = await jsonFile(path, ENVELOPE_LIMIT);
  checkBundle(bundle);
  return bundle;
}

export async function prepareSubmission(sourceDir, outFile) {
  const root = await realpath(sourceDir);
  const out = resolve(await realpath(dirname(resolve(outFile))), basename(outFile));
  const fromRoot = relative(root, out);
  expect(
    fromRoot !== "" &&
      (fromRoot === ".." ||
        fromRoot.startsWith("..\\") ||
        fromRoot.startsWith("../") ||
        resolve(root, fromRoot) === fromRoot),
    "Save the submission outside its source directory",
  );
  const bundle = await extensions.createSubmission(root);
  checkBundle(bundle);
  await writeFile(out, `${JSON.stringify(bundle)}\n`, { flag: "wx", mode: 0o600 });
  return bundle;
}
