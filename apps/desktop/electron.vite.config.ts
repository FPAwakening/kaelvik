import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

/** The dev server needs inline scripts for hot reload; the built application never allows them. */
function contentSecurityPolicy(dev: boolean): Plugin {
  return {
    name: "kaelvik-csp",
    transformIndexHtml: (html) =>
      html.replace("__SCRIPT_SRC__", dev ? "'self' 'unsafe-inline'" : "'self'"),
  };
}

export default defineConfig(({ command }) => ({
  // The workspace's own packages are compiled into the bundle, so the packaged
  // application carries no node_modules at all.
  main: {
    build: {
      externalizeDeps: {
        exclude: [
          "@kaelvik/agent-runtime",
          "@kaelvik/engine",
          "@kaelvik/extensions",
          "@kaelvik/protocol",
        ],
      },
    },
  },
  // A sandboxed preload script cannot be an ES module.
  preload: {
    build: { rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } } },
  },
  renderer: { plugins: [react(), contentSecurityPolicy(command === "serve")] },
}));
