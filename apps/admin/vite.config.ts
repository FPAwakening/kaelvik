import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The console is served by the control plane under /admin/. While developing,
// API calls are passed on to a control plane running locally.
export default defineConfig({
  base: "/admin/",
  plugins: [react()],
  server: { proxy: { "/v1": "http://127.0.0.1:7420" } },
  build: { chunkSizeWarningLimit: 1500 },
});
