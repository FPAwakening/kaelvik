import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { git } from "./worktrees.js";

const MAX_PATHS = 96;
const MAX_BYTES = 48 * 1024 * 1024;
const privateName =
  /(^|[\\/])(?:\.env(?:\..*)?|\.git|\.ssh|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.gitconfig|\.aws|\.azure|\.kube|\.docker|credentials(?:\..*)?|secrets?(?:\..*)?|passwords?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[\\/]|$)|\.(?:key|pem|p12|pfx)$/i;

interface GitVersion {
  branch: string;
  baseline: string;
  status: string;
}

async function gitVersion(project: string): Promise<GitVersion> {
  const [branch, baseline, status] = await Promise.all([
    git(project, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(project, ["rev-parse", "HEAD"]),
    git(project, ["status", "--porcelain", "--untracked-files=all"]),
  ]);
  return { branch: branch.trim(), baseline: baseline.trim(), status: status.trim() };
}

/** Git-visible checkout evidence, not an atomic snapshot of an externally editable filesystem.
 * Never read ignored/unrelated files, private credential paths, or symlink targets.
 */
export async function projectVersion(
  project: string,
  known?: GitVersion,
): Promise<string | undefined> {
  try {
    if (/^[\\/]{2}/.test(project)) return undefined;
    const root = await realpath(project);
    if (/^[\\/]{2}/.test(root)) return undefined;
    const gitRoot = await realpath((await git(project, ["rev-parse", "--show-toplevel"])).trim());
    if (gitRoot !== root) return undefined;
    const before = known ?? (await gitVersion(project));
    if (!before.branch || !before.baseline || before.branch === "HEAD") return undefined;
    const digest = createHash("sha256").update(JSON.stringify(before));
    if (!before.status) return digest.digest("hex");
    const [tracked, untracked] = await Promise.all([
      git(project, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]),
      git(project, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const paths = [...new Set((tracked + untracked).split("\0").filter(Boolean))].sort();
    if (!paths.length || paths.length > MAX_PATHS) return undefined;
    let bytes = 0;
    for (const path of paths) {
      if (privateName.test(path) || isAbsolute(path)) return undefined;
      const full = resolve(root, path);
      const link = relative(root, full);
      if (!link || link === ".." || link.startsWith(`..${sep}`) || isAbsolute(link))
        return undefined;
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        digest.update(JSON.stringify([path, "absent"]));
        continue;
      }
      if (!info.isFile() || info.isSymbolicLink() || (await realpath(full)) !== full)
        return undefined;
      bytes += info.size;
      if (bytes > MAX_BYTES) return undefined;
      const hash = (await git(project, ["hash-object", "--no-filters", "--", path])).trim();
      const after = await lstat(full);
      if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || !hash) return undefined;
      digest.update(JSON.stringify([path, hash]));
    }
    if (JSON.stringify(before) !== JSON.stringify(await gitVersion(project))) return undefined;
    return digest.digest("hex");
  } catch {
    return undefined;
  }
}
