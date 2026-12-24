/**
 * Verifies the offline-update feed end to end at the protocol level: what
 * electron-updater's generic provider does when a desktop on a closed
 * network checks `<server>/updates`. Run after `pnpm package` with the
 * release files dropped into the server's updates directory:
 *
 *   node scripts/verify-update-feed.mjs [updatesDir] [--mac]
 *
 * It starts a real control plane, points its updates root at the release
 * files (default: apps/desktop/release), then plays the client: parse
 * latest.yml, download the package with range requests as the updater's
 * differential downloader would, and check the sha512 the feed promised.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyMacUpdate } from "./verify-mac-update.mjs";

const release = resolve(process.argv[2] ?? "apps/desktop/release");
const channel = process.argv[3] === "--mac" ? "latest-mac.yml" : "latest.yml";
const ymlPath = join(release, channel);
if (!existsSync(ymlPath)) {
  console.error(`no ${channel} in ${release} — run pnpm package first`);
  process.exit(1);
}

const { createApp } = await import("../apps/server/dist/app.js");
const { configFromEnv } = await import("../apps/server/dist/config.js");

const data = join(tmpdir(), `kaelvik-feed-test-${process.pid}`);
// The feed serves its own directory; copy the actual selected artifact.
if (channel === "latest-mac.yml") await verifyMacUpdate(release);
mkdirSync(join(data, "updates"), { recursive: true });
copyFileSync(ymlPath, join(data, "updates", channel));
const yml = readFileSync(ymlPath, "utf8");
const exeMatch = /^path: (.+)$/m.exec(yml);
if (exeMatch === null) {
  console.error(`${channel} carries no path`);
  process.exit(1);
}
const exeName = exeMatch[1].trim();
copyFileSync(join(release, exeName), join(data, "updates", exeName));
if (existsSync(join(release, `${exeName}.blockmap`))) {
  copyFileSync(join(release, `${exeName}.blockmap`), join(data, "updates", `${exeName}.blockmap`));
}

const config = configFromEnv({ KAELVIK_SERVER_ADMIN_TOKEN: "feed-test-admin-token-0123456789" });
const app = await createApp({ ...config, dataDir: data, port: 0 }, { logger: false });
await app.listen(0);
const address = app.getHttpServer().address();
const port = typeof address === "object" && address !== null ? address.port : 0;
if (port === 0) {
  console.error("the test server did not bind a port");
  process.exit(1);
}
const base = `http://127.0.0.1:${port}/updates`;
const out = [];
const ok = (name, cond, extra = "") => {
  out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
};

try {
  // 1. latest.yml, exactly where the generic provider looks for it.
  const feedResponse = await fetch(`${base}/${channel}`);
  ok(`${channel} served`, feedResponse.status === 200);
  ok("yaml content type", (feedResponse.headers.get("content-type") ?? "").includes("yaml"));
  const served = await feedResponse.text();
  ok("version survives", served.includes("version:"));

  // 2. The package itself, whole, checking the sha512 the yml promised.
  const shaLine = /^sha512: (.+)$/m.exec(served);
  const pkg = await fetch(`${base}/${encodeURIComponent(exeName)}`);
  ok("package served", pkg.status === 200);
  const bytes = Buffer.from(await pkg.arrayBuffer());
  const digest = createHash("sha512").update(bytes).digest("base64");
  ok("sha512 matches the feed's promise", shaLine !== null && digest === shaLine[1].trim());

  // 3. Range requests — the differential downloader's way of reading pieces.
  const ranged = await fetch(`${base}/${encodeURIComponent(exeName)}`, {
    headers: { range: "bytes=0-1023" },
  });
  const rangedBytes = Buffer.from(await ranged.arrayBuffer());
  ok(
    "range request answered",
    ranged.status === 206 || ranged.status === 200,
    `status ${ranged.status}`,
  );
  ok(
    "range content matches",
    rangedBytes.length > 0 && bytes.subarray(0, rangedBytes.length).equals(rangedBytes),
  );

  // 4. The blockmap the updater diff-downloads with, when present.
  if (existsSync(join(data, "updates", `${exeName}.blockmap`))) {
    const blockmap = await fetch(`${base}/${encodeURIComponent(`${exeName}.blockmap`)}`);
    ok("blockmap served", blockmap.status === 200);
  }

  // 5. Nothing but flat names: traversal stays out.
  const traversal = await fetch(`${base}/..%2F..%2Fpackage.json`);
  ok("path traversal refused", traversal.status === 404);
} finally {
  await app.close();
  rmSync(data, { recursive: true, force: true, maxRetries: 5 });
}
console.log(out.join("\n"));
process.exit(out.every((line) => line.startsWith("PASS")) ? 0 : 1);
