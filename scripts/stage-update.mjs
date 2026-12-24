// Stages a built release into the control plane's offline update feed:
// copies the installer(s), latest*.yml and blockmaps from a release
// directory into `<dataDir>/updates/`, where GET /updates/<name> serves
// them to signed-in desktops.
//
//   node scripts/stage-update.mjs [releaseDir] [--data <dataDir>]
//
// releaseDir defaults to apps/desktop/release; --data defaults to
// KAELVIK_SERVER_DATA or .kaelvik-server. Rolling back is the same
// command pointed at a directory holding the previous version's files —
// the feed serves whatever is staged. A desktop only updates forward,
// so a real rollback means building the old tag with a new version
// number; staging the old files restores what the feed would have been.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyMacUpdate } from "./verify-mac-update.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--data");
const positional = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--data");
const source = resolve(positional[0] ?? "apps/desktop/release");
const dataDir = resolve(
  at >= 0 ? args[at + 1] : (process.env.KAELVIK_SERVER_DATA ?? ".kaelvik-server"),
);
const updates = join(dataDir, "updates");

if (statSync(source, { throwIfNoEntry: false }) === undefined) {
  console.error(`No such release directory: ${source}`);
  process.exit(1);
}

const FEED = /^(latest.*\.yml|.+\.(exe|dmg|AppImage|blockmap))$/;
const mac = existsSync(join(source, "latest-mac.yml")) ? await verifyMacUpdate(source) : undefined;
const macZips = new Set(mac?.zips.flatMap((zip) => [zip, `${zip}.blockmap`]));
const files = readdirSync(source).filter(
  (name) =>
    macZips.has(name) ||
    (FEED.test(name) &&
      !name.endsWith(".zip.blockmap") &&
      name !== "builder-debug.yml" &&
      name !== "builder-effective-config.yaml"),
);
if (files.length === 0) {
  console.error(`Nothing to stage in ${source}: no installers or feed files.`);
  process.exit(1);
}

mkdirSync(updates, { recursive: true });
// Stage payloads before exposing the new metadata to polling clients.
for (const name of files.filter((name) => !name.endsWith(".yml")))
  copyFileSync(join(source, name), join(updates, name));
for (const name of files.filter((name) => name.endsWith(".yml")))
  copyFileSync(join(source, name), join(updates, name));
console.log(`Staged ${files.length} file(s) into ${updates}:`);
for (const name of files) console.log(`  ${name}`);
