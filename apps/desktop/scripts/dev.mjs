// Runs electron-vite. Some editors' terminals set ELECTRON_RUN_AS_NODE, which
// makes Electron behave as plain Node; it is removed here.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve("electron-vite/package.json")), "bin/electron-vite.js");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
