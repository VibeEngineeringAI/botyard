import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { contentSecurityPolicy, devFramePolicy } from "./csp.ts";

// The dev server proxies the API so the client can use same-origin URLs.
// Set BOTYARD_API_TARGET to point the proxy at another server.
const apiTarget = process.env.BOTYARD_API_TARGET ?? "http://localhost:8787";
const port = Number(process.env.PORT ?? 5181);

export default defineConfig({
  // The CSP meta tag is added to built pages only (dev needs Vite's inline scripts); see csp.ts.
  plugins: [react(), tailwindcss(), devFramePolicy(), contentSecurityPolicy({ apiUrl: process.env.VITE_API_URL, extraConnect: process.env.BOTYARD_CSP_CONNECT_SRC })],
  // Absolute asset paths so deep links like /chats/abc load on a web server.
  // Native shells build with `pnpm build:native` (base "./") and use hash routing.
  base: "/",
  server: {
    port,
    strictPort: true,
    fs: {
      // Never expose server data directories (SQLite DB, secret-key, snapshots) through the Vite dev server.
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.data/**", "**/secret-key"],
    },
    proxy: {
      "/api": { target: apiTarget, changeOrigin: true },
      "/hooks": { target: apiTarget, changeOrigin: true },
    },
  },
  preview: { port, strictPort: true },
  build: {
    outDir: "dist",
    sourcemap: "hidden",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "router", test: /\/src\/app\/router\.tsx$/ }],
        },
      },
    },
    // Streamdown (markdown + sanitizer) is one ~550 kB chunk; it is split from the app code already.
    chunkSizeWarningLimit: 600,
  },
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
