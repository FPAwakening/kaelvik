// Builds an installer for this platform: the release build of the security
// core, the application bundle, then electron-builder. Run from the repo root
// with `pnpm package`. The version stamped into the installer and latest.yml
// comes from scripts/version.mjs (v* tag, KAELVIK_VERSION, or a dev
// pre-release), never from the package.json's placeholder.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseVersion } from "../../../scripts/version.mjs";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(desktop, "../..");
const version = releaseVersion(root);
console.log(`Packaging Kaelvik ${version}`);
const run = (command, args, cwd) => {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

run("cargo", ["build", "--release", "-p", "kaelvik-core"], root);
// Electron no longer downloads its binary in a postinstall script: the
// download happens lazily on the first `require("electron")`. Packaging
// never requires it, so a fresh checkout (CI) would reach electron-builder
// with `electronDist` pointing at a dist that does not exist yet.
run("node", ["-e", "require('electron')"], desktop);
run("pnpm", ["build"], root);
// Actions passes an unset secret as "". On macOS electron-builder resolves
// that empty CSC_LINK to the app directory and tries to import it as a certificate.
if (process.env.CSC_LINK === "") delete process.env.CSC_LINK;
// `--publish never`: an installer is made, nothing is uploaded anywhere.
run(
  "pnpm",
  [
    "exec",
    "electron-builder",
    "--publish",
    "never",
    `--config.extraMetadata.version=${version}`,
    ...process.argv.slice(2),
  ],
  desktop,
);
