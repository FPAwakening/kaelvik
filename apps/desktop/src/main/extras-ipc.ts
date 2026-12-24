import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { previewPackageSource } from "@kaelvik/extensions";
import { app, dialog, shell } from "electron";
import type { PolicyInfo } from "../shared.js";
import { importArt, listArt, removeArt } from "./art.js";
import { ctx, handle } from "./context.js";
import { registerHoronIpc } from "./horon-ipc.js";
import { t } from "./i18n.js";
import { Market } from "./market.js";
import { registerMarketDev } from "./market-dev-ipc.js";
import { registerMarketSubmission } from "./market-submission.js";
import { artDir, auditLog } from "./paths.js";

/** The extension market; its actions go on the record through the project's core. Constructed in `registerExtrasIpc` because `userData` is only final once index.ts has applied `KAELVIK_USER_DATA`. */
export let market: Market;

/** The market, its artwork store and the in-app audit viewer. */
export function registerExtrasIpc(
  developmentAllowed: () => boolean,
  contextPolicy: () => PolicyInfo | undefined,
): void {
  market = new Market({
    dir: join(app.getPath("userData"), "extensions"),
    appVersion: app.getVersion(),
    auditor: () => ctx().gateway,
  });
  handle("market:state", () => market.state());
  registerHoronIpc(market, contextPolicy);
  registerMarketDev(async () => {
    const rules = await market.state();
    return developmentAllowed() && !rules.disabled && !rules.managed && rules.types === undefined;
  });
  registerMarketSubmission(async () => {
    const rules = await market.state();
    return developmentAllowed() && !rules.disabled && !rules.managed && rules.types === undefined;
  });
  handle("market:previewSource", async () => {
    // The renderer cannot supply a path or reopen a previous selection.
    const shown = ctx().window;
    if (!shown) return;
    const picked = await dialog.showOpenDialog(shown, {
      title: t("market.author.pick"),
      properties: ["openDirectory"],
    });
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return;
    if (/^[\\/]{2}/.test(dir)) return { error: t("market.author.local") };
    try {
      return await previewPackageSource(dir, app.getVersion());
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return { error: message.replaceAll(dir, ".").slice(0, 1500) };
    }
  });
  handle("market:catalog", () => market.catalog());
  handle("market:details", (source: unknown, id: unknown, hash: unknown) =>
    market.details(source, id, hash),
  );
  handle("market:install", (source: unknown, id: unknown, hash: unknown) =>
    market.install(source, id, hash),
  );
  handle("market:update", (id: unknown, hash: unknown) => market.update(id, hash));
  handle("market:rollback", (id: unknown) => market.rollback(id));
  handle("market:enable", (id: unknown, enabled: unknown) => market.setEnabled(id, enabled));
  handle("market:uninstall", (id: unknown) => market.uninstall(id));
  handle("market:reviewSources", (sources: unknown, revision: unknown) =>
    market.reviewSources(sources, revision),
  );
  handle("market:sources", (sources: unknown, revision: unknown, token: unknown) =>
    market.saveSources(sources, revision, token),
  );
  handle("market:active", () => market.active());
  handle("art:list", () => listArt(artDir()));
  handle("art:import", async () => {
    const shown = ctx().window;
    if (shown === undefined) return [];
    const picked = await dialog.showOpenDialog(shown, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: t("main.art.filter"), extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    return importArt(artDir(), picked.canceled ? [] : picked.filePaths);
  });
  handle("art:remove", (id: unknown) => removeArt(artDir(), typeof id === "string" ? id : ""));
  handle("audit:open", () => {
    if (existsSync(auditLog())) shell.showItemInFolder(auditLog());
  });
  handle("audit:read", () => {
    // The newest entries first, for the in-app viewer. Reading the tail window only:
    // the log is append-only and can grow without bound, and the viewer is a look at
    // what happened lately, never the compliance export — the file itself is that.
    try {
      if (!existsSync(auditLog())) return [];
      const TAIL = 512 * 1024;
      const size = statSync(auditLog()).size;
      const fd = openSync(auditLog(), "r");
      try {
        const length = Math.min(size, TAIL);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, Math.max(0, size - length));
        const text = buffer.toString("utf8");
        const lines = text.split("\n");
        // The first line of a tail window may be cut in half; drop it.
        if (size > TAIL) lines.shift();
        const entries: unknown[] = [];
        for (const line of lines) {
          if (line.trim() === "") continue;
          try {
            entries.push(JSON.parse(line));
          } catch {
            // A half-written line at the end of the file is not corruption of the rest.
          }
        }
        return entries.reverse().slice(0, 1000);
      } finally {
        closeSync(fd);
      }
    } catch {
      return [];
    }
  });
}
