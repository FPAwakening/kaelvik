/** One file's part of a git patch, as the review shows it. */
export interface PatchFile {
  path: string;
  /** The hunks, from the first `@@`; empty for a binary file or a change of mode only. */
  hunks: string;
  binary: boolean;
}

/** Splits `git diff` output into its files, dropping the header lines the diff view does not read. */
export function patchFiles(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  for (const part of patch.split(/^(?=diff --git )/m)) {
    if (!part.startsWith("diff --git ")) continue;
    const lines = part.split("\n");
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(lines[0] ?? "");
    const added = lines.find((line) => line.startsWith("+++ b/"));
    const path = added?.slice(6) ?? header?.[2] ?? header?.[1] ?? "";
    const first = lines.findIndex((line) => line.startsWith("@@"));
    files.push({
      path,
      hunks: first < 0 ? "" : lines.slice(first).join("\n").replace(/\n$/, ""),
      binary: lines.some((line) => line.startsWith("Binary files") || line === "GIT binary patch"),
    });
  }
  return files;
}
