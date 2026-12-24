// A release ZIP must be the artifact the native updater actually selects.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { releaseVersion } from "./version.mjs";

const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAC_ZIP = /^Kaelvik-(.+)-(x64|arm64)-mac\.zip$/;
const HASH = /^[A-Za-z0-9+/]{86}==$/;
const FEED = "latest-mac.yml";
const BASE = new URL("https://updates.invalid/");

export function isMacUpdateZip(name) {
  const match = MAC_ZIP.exec(name);
  return match !== null && VERSION.test(match[1]);
}

async function sha512(path) {
  const digest = createHash("sha512");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("base64");
}

/**
 * Parse the real updater format and verify the bytes before distribution.
 * Without expectedArch, a separately staged mirror may serve both architectures.
 */
export async function verifyMacUpdate(directory, expectedVersion, expectedArch, feedName = FEED) {
  const {
    findFile,
    parseUpdateInfo,
    resolveFiles,
  } = require("electron-updater/out/providers/Provider.js");
  const { MacUpdater } = require("electron-updater/out/MacUpdater.js");
  const raw = readFileSync(join(directory, feedName), "utf8");
  const info = parseUpdateInfo(raw, feedName, new URL(feedName, BASE));
  assert.ok(
    typeof info.version === "string" && VERSION.test(info.version),
    "invalid macOS feed version",
  );
  if (expectedVersion !== undefined)
    assert.equal(info.version, expectedVersion, "unexpected macOS version");
  assert.ok(Array.isArray(info.files) && info.files.length > 0, "missing macOS feed files");
  const names = new Set();
  const zips = new Set();
  const arches = new Set();
  for (const file of info.files) {
    const matchingName = ["x64", "arm64"].find((arch) =>
      ["zip", "dmg"].some((type) => file.url === `Kaelvik-${info.version}-${arch}-mac.${type}`),
    );
    assert.ok(matchingName, "unexpected macOS artifact path/version/architecture");
    assert.ok(!names.has(file.url), "duplicate macOS artifact");
    names.add(file.url);
    const path = join(directory, file.url);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), "macOS artifact is not a regular file");
    assert.ok(typeof file.sha512 === "string" && HASH.test(file.sha512), "invalid artifact hash");
    assert.equal(await sha512(path), file.sha512, "artifact digest mismatch");
    if (file.size !== undefined || isMacUpdateZip(file.url))
      assert.equal(stat.size, file.size, "artifact size mismatch");
    if (isMacUpdateZip(file.url)) {
      const blockmap = `${file.url}.blockmap`;
      const mapStat = lstatSync(join(directory, blockmap));
      assert.ok(
        mapStat.isFile() && !mapStat.isSymbolicLink() && mapStat.size > 0,
        "missing ZIP blockmap",
      );
      zips.add(file.url);
      arches.add(matchingName);
      names.add(blockmap);
    }
  }
  for (const file of info.files) {
    assert.ok(zips.has(file.url.replace(/\.dmg$/, ".zip")), "macOS architecture lacks a ZIP");
  }
  assert.ok(arches.size > 0, "no macOS ZIP");
  for (const zip of zips) {
    const dmg = zip.replace(/\.zip$/, ".dmg");
    const dmgStat = lstatSync(join(directory, dmg));
    assert.ok(dmgStat.isFile() && !dmgStat.isSymbolicLink(), "missing macOS manual installer");
    names.add(dmg);
    const blockmap = `${dmg}.blockmap`;
    if (existsSync(join(directory, blockmap))) {
      assert.ok(lstatSync(join(directory, blockmap)).isFile(), "invalid DMG blockmap");
      names.add(blockmap);
    }
  }
  assert.ok(
    zips.has(info.path) && info.sha512 === info.files.find((file) => file.url === info.path).sha512,
    "legacy feed path/hash must refer to a ZIP",
  );
  if (expectedArch !== undefined)
    assert.ok(arches.has(expectedArch), "runner architecture lacks a ZIP");
  const files = resolveFiles(info, BASE);
  for (const arch of arches) {
    const selected = findFile(MacUpdater.filterFilesForArch(files, arch === "arm64"), "zip", [
      "pkg",
      "dmg",
    ]);
    assert.equal(
      selected?.info.url,
      `Kaelvik-${info.version}-${arch}-mac.zip`,
      "updater selected wrong architecture",
    );
  }
  // A reused build directory must never add irrelevant ZIPs to a release upload.
  for (const name of readdirSync(directory)) {
    if (isMacUpdateZip(name) || MAC_ZIP.test(name))
      assert.ok(zips.has(name), "unreferenced macOS ZIP");
  }
  return { version: info.version, names: [...names].sort(), zips: [...zips].sort() };
}

if (import.meta.main) {
  const directory = resolve(process.argv[2] ?? "apps/desktop/release");
  const version = releaseVersion();
  assert.ok(VERSION.test(version), "invalid release version");
  const channel = /^(?:\d+\.){2}\d+-([0-9A-Za-z-]+)/.exec(version)?.[1] ?? "latest";
  const feed = `${channel}-mac.yml`;
  assert.ok(existsSync(join(directory, feed)), `missing ${feed}`);
  const result = await verifyMacUpdate(directory, version, process.arch, feed);
  console.log(`Verified macOS update ${result.version}: ${result.zips.join(", ")}`);
  if (process.env.GITHUB_OUTPUT) {
    const files = [feed, ...result.names].map((name) => join(directory, name));
    appendFileSync(process.env.GITHUB_OUTPUT, `mac-artifacts<<EOF\n${files.join("\n")}\nEOF\n`);
  }
}
