import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, dialog } from "electron";
import desktop from "../../package.json" with { type: "json" };

// A direct .mjs test entry otherwise reports Electron's own version to the compatibility check.
app.getVersion = () => desktop.version;
const project = join(dirname(process.env.KAELVIK_USER_DATA), "project");
const runtime = join(project, "acme.review-removal");
dialog.showOpenDialog = async (_window, { properties }) => ({
  canceled: false,
  filePaths: [
    properties.includes("createDirectory")
      ? project
      : existsSync(runtime)
        ? runtime
        : join(project, "local.meeting-notes"),
  ],
});
dialog.showSaveDialog = async () => ({
  canceled: false,
  filePath: join(
    project,
    existsSync(runtime) ? "review-removal.submission.json" : "notes.submission.json",
  ),
});
await import("../../out/main/index.js");
