import { dirname, join } from "node:path";
import { app, dialog } from "electron";
import desktop from "../../package.json" with { type: "json" };

app.getVersion = () => desktop.version;
const project = join(dirname(process.env.KAELVIK_USER_DATA), "project");
dialog.showOpenDialog = async (_window, { properties }) => ({
  canceled: false,
  filePaths: [
    join(project, properties.includes("openDirectory") ? "dev-source" : "dev.submission.json"),
  ],
});
dialog.showSaveDialog = async () => ({
  canceled: false,
  filePath: join(project, "dev.submission.json"),
});
await import("../../out/main/index.js");
