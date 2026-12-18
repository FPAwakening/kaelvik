import type { Locale } from "@kaelvik/i18n";
import { app } from "electron";
import type { UsageInsights } from "../shared.js";
import { ctx, handle } from "./context.js";
import type { Host } from "./host.js";
import { setLocale } from "./i18n.js";

/** Application-level actions: locale, window chrome, relaunch and usage statistics. */
export function registerAppIpc(host: Host): void {
  handle("app:locale", (locale: unknown) => {
    if (typeof locale === "string") setLocale(locale as Locale);
  });
  handle("app:window-theme", (theme: unknown) => {
    if (typeof theme !== "object" || theme === null) return;
    const { bg, fg } = theme as { bg?: unknown; fg?: unknown };
    if (typeof bg !== "string" || typeof fg !== "string") return;
    const win = ctx().window;
    if (win === undefined || win.isDestroyed()) return;
    try {
      win.setBackgroundColor(bg);
      if (process.platform === "win32") {
        win.setTitleBarOverlay?.({ color: bg, symbolColor: fg, height: 42 });
      }
    } catch {
      // Non-hex CSS colors or platforms without overlay support are ignored safely.
    }
  });
  handle("app:info", () => host.info());
  handle("app:relaunch", () => {
    app.relaunch();
    app.quit();
  });
  handle("app:stats", () => host.stats());
  handle("app:usage-insights", async (range: unknown): Promise<UsageInsights> => {
    const insights = host.usageLedger.insights(
      range === "today" || range === "30d" || range === "all" ? range : "7d",
    );
    // The ledger keeps no titles: they are the person's words. They come from the store, as the list's do.
    const core = ctx().gateway;
    const [listed, marked] = await Promise.all([
      host.storing() && core !== undefined ? core.listSessions().catch(() => []) : [],
      host.marks.all(),
    ]);
    const titles = new Map(listed.map((item) => [item.id, item.title]));
    for (const c of host.live.values()) if (c.title !== "") titles.set(c.id, c.title);
    return {
      ...insights,
      sessions: insights.sessions.map((row) => {
        const title = marked[row.id]?.title ?? titles.get(row.id);
        return title === undefined ? row : { ...row, title };
      }),
    };
  });
}
