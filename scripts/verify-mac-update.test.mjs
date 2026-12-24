import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isMacUpdateZip, verifyMacUpdate } from "./verify-mac-update.mjs";

// Protocol fixtures only: these are never offered as installable macOS apps.
const version = "0.1.2";
const archive = (arch) => `Kaelvik-${version}-${arch}-mac.zip`;

test("builder target and artifact name template produce the verifier's expected ZIP names", () => {
  const desktopRequire = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
  const builderRequire = createRequire(desktopRequire.resolve("electron-builder/package.json"));
  const { expandMacro } = builderRequire("app-builder-lib/out/util/macroExpander.js");
  const { build } = desktopRequire("./package.json");
  assert.ok(build.mac.target.includes("dmg"));
  assert.ok(build.mac.target.includes("zip"));
  for (const arch of ["x64", "arm64"]) {
    const name = expandMacro(build.mac.artifactName, arch, { version }, { ext: "zip" });
    assert.equal(name, archive(arch));
    assert.ok(isMacUpdateZip(name));
  }
});
function fixture(t, arches = ["arm64", "x64"], artifactVersion = version) {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-mac-feed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "release");
  mkdirSync(release);
  const files = [];
  for (const arch of arches) {
    for (const extension of ["zip", "dmg"]) {
      const url = `Kaelvik-${artifactVersion}-${arch}-mac.${extension}`;
      const bytes = Buffer.from(`test-only bytes for ${url}: ${"a".repeat(2000)}`);
      writeFileSync(join(release, url), bytes);
      files.push({
        url,
        sha512: createHash("sha512").update(bytes).digest("base64"),
        size: bytes.length,
      });
      if (extension === "zip") writeFileSync(join(release, `${url}.blockmap`), "test map");
    }
  }
  const info = { version: artifactVersion, files, path: files[0].url, sha512: files[0].sha512 };
  // Use the same keys and YAML structure as the builder's update feed.
  const write = () =>
    writeFileSync(
      join(release, "latest-mac.yml"),
      [
        `version: ${info.version}`,
        "files:",
        ...info.files.flatMap(({ url, sha512, size }) => [
          `  - url: ${url}`,
          `    sha512: ${sha512}`,
          `    size: ${size}`,
        ]),
        `path: ${info.path}`,
        `sha512: ${info.sha512}`,
        "",
      ].join("\n"),
    );
  write();
  return { root, release, info, write };
}

test("explicit names match both updater architectures and the selected release", async (t) => {
  const { release } = fixture(t);
  const verified = await verifyMacUpdate(release, version, "arm64");
  assert.deepEqual(verified.zips, [archive("arm64"), archive("x64")]);
  await assert.rejects(verifyMacUpdate(release, "0.1.3"), /version/);
  assert.equal(isMacUpdateZip("customer-backup.zip"), false);
  assert.equal(isMacUpdateZip(archive("arm64")), true);
  assert.equal(isMacUpdateZip("Kaelvik-0.1.2-nonsense-mac.zip"), false);
});

test("feed rejects a missing architecture and tampered ZIP content", async (t) => {
  const { release } = fixture(t, ["x64"]);
  await assert.rejects(verifyMacUpdate(release, version, "arm64"), /architecture/);
  writeFileSync(join(release, archive("x64")), "modified bytes");
  await assert.rejects(verifyMacUpdate(release), /digest/);
});

test("feed rejects a DMG-only entry, traversal, or unrelated release ZIP", async (t) => {
  const { release, info, write } = fixture(t, ["x64"]);
  const original = info.files[0];
  info.files[0] = { ...original, url: "../private.zip" };
  write();
  await assert.rejects(verifyMacUpdate(release), /path/);
  info.files.shift();
  write();
  await assert.rejects(verifyMacUpdate(release), /ZIP/);
  info.files.unshift(original);
  write();
  writeFileSync(join(release, "Kaelvik-0.1.1-x64-mac.zip"), "old package");
  await assert.rejects(verifyMacUpdate(release), /unreferenced/);
});

test("offline staging copies only the verified Mac ZIP and blockmap", (t) => {
  const { root, release } = fixture(t, ["arm64"]);
  writeFileSync(join(release, "customer-backup.zip"), "not an update");
  writeFileSync(join(release, "customer-backup.zip.blockmap"), "not an update");
  const data = join(root, "data");
  execFileSync(process.execPath, ["scripts/stage-update.mjs", release, "--data", data]);
  const stage = join(data, "updates");
  assert.deepEqual(readdirSync(stage).sort(), [
    archive("arm64").replace(/\.zip$/, ".dmg"),
    archive("arm64"),
    `${archive("arm64")}.blockmap`,
    "latest-mac.yml",
  ]);
  assert.deepEqual(
    readFileSync(join(stage, archive("arm64"))),
    readFileSync(join(release, archive("arm64"))),
  );
});

test("a staged macOS ZIP feed is served by the real offline update controller", (t) => {
  const { root, release } = fixture(t, ["x64"], "0.1.2-dev.5+abc123");
  const data = join(root, "mirror");
  execFileSync(process.execPath, ["scripts/stage-update.mjs", release, "--data", data]);
  const result = execFileSync(
    process.execPath,
    ["scripts/verify-update-feed.mjs", join(data, "updates"), "--mac"],
    {
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.match(result, /PASS latest-mac\.yml served/);
  assert.match(result, /PASS sha512 matches/);
  assert.match(result, /PASS blockmap served/);
  assert.match(result, /PASS range content matches/);
  assert.match(result, /PASS path traversal refused/);
  t.diagnostic(result.trim());
});
