import { autoUpdater } from "electron-updater";

/**
 * Watches the control plane for a newer package: the server serves whatever
 * release files an administrator dropped into `<dataDir>/updates`, at the
 * address the desktop already talks to, so the feed works on a closed
 * network. A downloaded update installs when the app quits; `onReady` tells
 * the window the version waiting for it.
 */
export function watchUpdates(onReady: (version: string) => void): void {
  const server = (process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "");
  if (server === "") return;
  autoUpdater.setFeedURL({ provider: "generic", url: `${server}/updates` });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("update-downloaded", (info) => onReady(info.version));
  const check = () => autoUpdater.checkForUpdates().catch(() => undefined);
  // Give the window a moment to come up before the first check, then look twice a day.
  setTimeout(check, 20_000).unref();
  setInterval(check, 12 * 60 * 60 * 1000).unref();
}
