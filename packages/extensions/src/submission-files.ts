const FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,4}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** One portable data file that may leave the author's machine in a submission. */
export function checkSubmissionFile(path: string, bytes: Buffer): void {
  const parts = path.split("/");
  if (
    path.length > 240 ||
    !FILE.test(path) ||
    !/\.(?:json|md|png|jpe?g|webp)$/i.test(path) ||
    parts.some(
      (p) => p.length > 128 || /\.$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
    ) ||
    /^(?:manifest|package|package-lock)\.json$/i.test(parts.at(-1) ?? "") ||
    (path.toLowerCase() === "extension.json" && path !== "extension.json")
  )
    throw new Error("Unsupported submission file");
  if (/\.(?:md|json)$/i.test(path)) {
    const text = utf8.decode(bytes);
    if (text.includes("\u0000") || /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text))
      throw new Error("Submission contains unsupported text or private key material");
    if (/\.json$/i.test(path)) {
      try {
        JSON.parse(text);
      } catch {
        throw new Error("Invalid submission JSON");
      }
    }
  } else {
    const valid = /\.png$/i.test(path)
      ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      : /\.webp$/i.test(path)
        ? bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP"
        : bytes.subarray(0, 3).toString("hex") === "ffd8ff";
    if (!valid) throw new Error("Invalid submission image");
  }
}
