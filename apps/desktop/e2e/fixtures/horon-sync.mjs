import { dirname, join } from "node:path";
import { app, dialog } from "electron";
import desktop from "../../package.json" with { type: "json" };

app.getVersion = () => desktop.version;
const project = join(dirname(process.env.KAELVIK_USER_DATA), "project");
dialog.showOpenDialog = async () => ({
  canceled: false,
  filePaths: [join(project, "horon-export.json")],
});
await import("../../out/main/index.js");
