import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectVersion } from "./group-project-version.js";

it("binds Git-visible changed contents and branch without reading ignored or private paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "kaelvik-group-version-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    git("init", "-q");
    await writeFile(join(root, "README.md"), "initial\n");
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    git("add", ".");
    git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "initial");
    const original = await projectVersion(root);
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(root, "ignored.txt"), "ignored simulation");
    expect(await projectVersion(root)).toBe(original);
    await writeFile(join(root, "README.md"), "dirty A\n");
    const dirty = await projectVersion(root);
    expect(dirty).toMatch(/^[0-9a-f]{64}$/);
    expect(dirty).not.toBe(original);
    await writeFile(join(root, "README.md"), "dirty B\n");
    expect(await projectVersion(root)).not.toBe(dirty);
    await writeFile(join(root, "README.md"), "initial\n");
    await writeFile(join(root, "new.txt"), "first");
    const untracked = await projectVersion(root);
    expect(untracked).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(root, "new.txt"), "second");
    expect(await projectVersion(root)).not.toBe(untracked);
    await writeFile(join(root, ".env"), "synthetic secret");
    expect(await projectVersion(root)).toBeUndefined();
    await rm(join(root, ".env"));
    await writeFile(join(root, ".npmrc"), "synthetic registry credential");
    expect(await projectVersion(root)).toBeUndefined();
    await rm(join(root, ".npmrc"));
    await rm(join(root, "new.txt"));
    git("switch", "-qc", "other");
    expect(await projectVersion(root)).not.toBe(original);
    await mkdir(join(root, "nested"));
    expect(await projectVersion(join(root, "nested"))).toBeUndefined();
    // Windows can prohibit unprivileged symbolic links; the underlying
    // conservative validation is also exercised by the private-file case.
    try {
      await symlink(join(root, "README.md"), join(root, "link.txt"), "file");
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        throw error;
      return;
    }
    expect(await projectVersion(root)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
