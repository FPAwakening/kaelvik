import { realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { createSubmission, decodeSubmission } from "@kaelvik/extensions";
import { type BrowserWindow, dialog } from "electron";
import type { SubmissionDraft } from "../shared.js";
import { ctx, handle } from "./context.js";
import { t } from "./i18n.js";

const local = (path: string) => isAbsolute(path) && !/^[\\/]{2}/.test(path);
const clean = (error: unknown, path: string) =>
  error instanceof Error
    ? error.message.replaceAll(path, ".").slice(0, 500)
    : t("market.submission.failed");

export function registerMarketSubmission(allowed: () => Promise<boolean>) {
  const drafts = new WeakMap<BrowserWindow, { dir: string; digest: string; expires: number }>();
  handle("market:submissionDraft", async () => {
    const window = ctx().window;
    if (!window) return;
    drafts.delete(window);
    if (!(await allowed())) return { error: t("market.submission.denied") };
    const pick = await dialog.showOpenDialog(window, {
      title: t("market.submission.pick"),
      properties: ["openDirectory"],
    });
    const dir = pick.filePaths[0];
    if (pick.canceled || !dir) return;
    if (!local(dir)) return { error: t("market.author.local") };
    try {
      const bundle = await createSubmission(dir);
      const { channel } = decodeSubmission(bundle);
      const { id, version, type, permissions, packageDigest, files } = bundle;
      drafts.set(window, { dir, digest: packageDigest, expires: Date.now() + 10 * 60_000 });
      return {
        id,
        channel,
        version,
        type,
        permissions,
        packageDigest,
        files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
      } satisfies SubmissionDraft;
    } catch (error) {
      return { error: clean(error, dir) };
    }
  });
  handle("market:submissionSave", async (digest: unknown) => {
    const window = ctx().window;
    if (!window) return;
    const pending = drafts.get(window);
    const current = () =>
      pending &&
      drafts.get(window) === pending &&
      pending.digest === digest &&
      pending.expires > Date.now();
    if (!pending || !current()) return { error: t("market.submission.changed") };
    if (!(await allowed())) return { error: t("market.submission.denied") };
    const pick = await dialog.showSaveDialog(window, {
      title: t("market.submission.save"),
      defaultPath: `${basename(pending.dir)}-${pending.digest.slice(0, 12)}.submission.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    const dst = pick.filePath;
    if (pick.canceled || !dst) return;
    if (!local(dst) || !dst.toLowerCase().endsWith(".json"))
      return { error: t("market.submission.destination") };
    try {
      const directory = await realpath(pending.dir);
      const output = join(await realpath(dirname(dst)), basename(dst));
      const path = relative(directory, output);
      if (
        !local(output) ||
        !local(directory) ||
        !(isAbsolute(path) || /^\.\.(?:[\\/]|$)/.test(path))
      )
        return { error: t("market.submission.destination") };
      const bundle = await createSubmission(pending.dir);
      if (bundle.packageDigest !== pending.digest || !current())
        return { error: t("market.submission.changed") };
      if (!(await allowed())) return { error: t("market.submission.denied") };
      await writeFile(output, `${JSON.stringify(bundle)}\n`, { flag: "wx", mode: 0o600 });
      drafts.delete(window);
      return { name: basename(dst) };
    } catch (error) {
      return {
        error:
          (error as NodeJS.ErrnoException)?.code === "EEXIST"
            ? t("market.submission.destination")
            : t("market.submission.failed"),
      };
    }
  });
}
