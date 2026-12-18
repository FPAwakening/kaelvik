import "node:module";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

// electron.vite.config.ts
/** The dev server needs inline scripts for hot reload; the built application never allows them. */
function contentSecurityPolicy(dev) {
  return {
    name: "kaelvik-csp",
    transformIndexHtml: (html) =>
      html.replace("__SCRIPT_SRC__", dev ? "'self' 'unsafe-inline'" : "'self'"),
  };
}
var electron_vite_config_default = defineConfig(({ command }) => ({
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
  preload: {
    build: {
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: { plugins: [react(), contentSecurityPolicy(command === "serve")] },
}));

export { electron_vite_config_default as default };

//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZWxlY3Ryb24udml0ZS5jb25maWcuanMiLCJuYW1lcyI6W10sInNvdXJjZXMiOlsiQzovVXNlcnMvc3VuZGEvRG9jdW1lbnRzL0VSUC1BZ2VudC9hcHBzL2Rlc2t0b3AvZWxlY3Ryb24udml0ZS5jb25maWcudHMiXSwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHJlYWN0IGZyb20gXCJAdml0ZWpzL3BsdWdpbi1yZWFjdFwiO1xuaW1wb3J0IHsgZGVmaW5lQ29uZmlnIH0gZnJvbSBcImVsZWN0cm9uLXZpdGVcIjtcbmltcG9ydCB0eXBlIHsgUGx1Z2luIH0gZnJvbSBcInZpdGVcIjtcblxuLyoqIFRoZSBkZXYgc2VydmVyIG5lZWRzIGlubGluZSBzY3JpcHRzIGZvciBob3QgcmVsb2FkOyB0aGUgYnVpbHQgYXBwbGljYXRpb24gbmV2ZXIgYWxsb3dzIHRoZW0uICovXG5mdW5jdGlvbiBjb250ZW50U2VjdXJpdHlQb2xpY3koZGV2OiBib29sZWFuKTogUGx1Z2luIHtcbiAgcmV0dXJuIHtcbiAgICBuYW1lOiBcImthZWx2aWstY3NwXCIsXG4gICAgdHJhbnNmb3JtSW5kZXhIdG1sOiAoaHRtbCkgPT5cbiAgICAgIGh0bWwucmVwbGFjZShcIl9fU0NSSVBUX1NSQ19fXCIsIGRldiA/IFwiJ3NlbGYnICd1bnNhZmUtaW5saW5lJ1wiIDogXCInc2VsZidcIiksXG4gIH07XG59XG5cbmV4cG9ydCBkZWZhdWx0IGRlZmluZUNvbmZpZygoeyBjb21tYW5kIH0pID0+ICh7XG4gIC8vIFRoZSB3b3Jrc3BhY2UncyBvd24gcGFja2FnZXMgYXJlIGNvbXBpbGVkIGludG8gdGhlIGJ1bmRsZSwgc28gdGhlIHBhY2thZ2VkXG4gIC8vIGFwcGxpY2F0aW9uIGNhcnJpZXMgbm8gbm9kZV9tb2R1bGVzIGF0IGFsbC5cbiAgbWFpbjoge1xuICAgIGJ1aWxkOiB7XG4gICAgICBleHRlcm5hbGl6ZURlcHM6IHtcbiAgICAgICAgZXhjbHVkZTogW1xuICAgICAgICAgIFwiQGthZWx2aWsvYWdlbnQtcnVudGltZVwiLFxuICAgICAgICAgIFwiQGthZWx2aWsvZW5naW5lXCIsXG4gICAgICAgICAgXCJAa2FlbHZpay9leHRlbnNpb25zXCIsXG4gICAgICAgICAgXCJAa2FlbHZpay9wcm90b2NvbFwiLFxuICAgICAgICBdLFxuICAgICAgfSxcbiAgICB9LFxuICB9LFxuICAvLyBBIHNhbmRib3hlZCBwcmVsb2FkIHNjcmlwdCBjYW5ub3QgYmUgYW4gRVMgbW9kdWxlLlxuICBwcmVsb2FkOiB7XG4gICAgYnVpbGQ6IHsgcm9sbHVwT3B0aW9uczogeyBvdXRwdXQ6IHsgZm9ybWF0OiBcImNqc1wiLCBlbnRyeUZpbGVOYW1lczogXCJbbmFtZV0uY2pzXCIgfSB9IH0sXG4gIH0sXG4gIHJlbmRlcmVyOiB7IHBsdWdpbnM6IFtyZWFjdCgpLCBjb250ZW50U2VjdXJpdHlQb2xpY3koY29tbWFuZCA9PT0gXCJzZXJ2ZVwiKV0gfSxcbn0pKTtcbiJdLCJtYXBwaW5ncyI6Ijs7Ozs7QUFLQSxTQUFTLHNCQUFzQixLQUFzQjtDQUNuRCxPQUFPO0VBQ0wsTUFBTTtFQUNOLHFCQUFxQixTQUNuQixLQUFLLFFBQVEsa0JBQWtCLE1BQU0sMkJBQTJCLFFBQVE7Q0FDNUU7QUFDRjtBQUVBLElBQUEsK0JBQWUsY0FBYyxFQUFFLGVBQWU7Q0FHNUMsTUFBTSxFQUNKLE9BQU8sRUFDTCxpQkFBaUIsRUFDZixTQUFTO0VBQ1A7RUFDQTtFQUNBO0VBQ0E7Q0FDRixFQUNGLEVBQ0YsRUFDRjtDQUVBLFNBQVMsRUFDUCxPQUFPLEVBQUUsZUFBZSxFQUFFLFFBQVE7RUFBRSxRQUFRO0VBQU8sZ0JBQWdCO0NBQWEsRUFBRSxFQUFFLEVBQ3RGO0NBQ0EsVUFBVSxFQUFFLFNBQVMsQ0FBQyxNQUFNLEdBQUcsc0JBQXNCLFlBQVksT0FBTyxDQUFDLEVBQUU7QUFDN0UsRUFBRSJ9
