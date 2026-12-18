// The release version, from the highest-precedence source that exists:
//   1. KAELVIK_VERSION — an explicit stamp, for manual builds.
//   2. GITHUB_REF_NAME when it is a v* tag — CI release builds.
//   3. `git describe --tags --match v*` — commits after the latest tag
//      become semver pre-releases of it (v1.2.0-5-gabc123 -> 1.2.0-dev.5).
//   4. "0.0.0" — no tags anywhere yet.
// The result is always semver, because electron-builder writes it into
// latest.yml and the updater compares versions numerically.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The release version to stamp the build with. */
export function releaseVersion(root = process.cwd()) {
  const explicit = process.env.KAELVIK_VERSION;
  if (explicit !== undefined && explicit !== "") return explicit.replace(/^v/, "");
  const ref = process.env.GITHUB_REF_NAME;
  if (process.env.GITHUB_REF_TYPE === "tag" && ref !== undefined && ref.startsWith("v"))
    return ref.slice(1);
  try {
    const described = execFileSync(
      "git",
      ["describe", "--tags", "--match", "v*", "--long", "--always"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const match = /^v?(\d+\.\d+\.\d+)-(\d+)-g([0-9a-f]+)$/.exec(described);
    if (match !== null) return `${match[1]}-dev.${match[2]}+${match[3]}`;
    const tag = /^v(\d+\.\d+\.\d+)$/.exec(described);
    if (tag !== null) return tag[1];
    return `0.0.0-dev.${described}`;
  } catch {
    return "0.0.0";
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  console.log(releaseVersion());
