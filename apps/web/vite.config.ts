import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { contentSecurityPolicy, devFramePolicy } from "./csp.ts";

// The dev server proxies the API so the client can use same-origin URLs.
// Set BOTYARD_API_TARGET to point the proxy at another server.
const apiTarget = process.env.BOTYARD_API_TARGET ?? "http://localhost:8787";
const port = Number(process.env.PORT ?? 5181);

/**
 * The font files the first screen draws with: body text (Inter) and headings (Space Grotesk), Latin
 * subset only. The other subsets stay in the CSS and load by `unicode-range` when a page uses them.
 */
export const PRELOAD_FONTS = ["inter-latin-wght-normal", "space-grotesk-latin-wght-normal"] as const;

/** Adds `<link rel="preload">` for PRELOAD_FONTS, so they download with the CSS instead of after it. */
export function preloadFonts(names: readonly string[] = PRELOAD_FONTS): Plugin {
  let base = "/";
  return {
    name: "botyard-preload-fonts",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        const files = Object.keys(ctx.bundle ?? {});
        return names.map((name) => {
          const file = files.find((f) => f.startsWith(`assets/${name}-`) && f.endsWith(".woff2"));
          if (!file) throw new Error(`The font file ${name} is not in the build: update PRELOAD_FONTS in vite.config.ts.`);
          // Fonts are fetched in CORS mode even from this origin; a preload without `crossorigin` is not reused.
          return { tag: "link", attrs: { rel: "preload", href: base + file, as: "font", type: "font/woff2", crossorigin: true }, injectTo: "head" };
        });
      },
    },
  };
}

/** Text assets worth compressing ahead of time; images and fonts are compressed already. */
export const PRECOMPRESS = /\.(?:js|mjs|css|svg|json|wasm|webmanifest)$/;
const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/**
 * Writes `<file>.br` and `<file>.gz` beside each hashed text asset, for a server that picks one by
 * `Accept-Encoding` (apps/server/src/lib/static-web.ts; nginx `gzip_static`). A variant that saves
 * under a tenth is left out. Only for absolute-base (web) builds: the desktop and mobile shells read
 * files from disk and would only carry the extra bytes.
 */
export function precompressAssets(): Plugin {
  let base = "/";
  return {
    name: "botyard-precompress",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    async writeBundle(options, bundle) {
      if (!base.startsWith("/") || !options.dir) return;
      const dir = options.dir;
      const files = Object.keys(bundle).filter((f) => f.startsWith("assets/") && PRECOMPRESS.test(f));
      await Promise.all(files.map((file) => precompressFile(join(dir, file))));
    },
  };
}

export async function precompressFile(path: string): Promise<void> {
  const data = await readFile(path);
  if (data.byteLength < 1024) return;
  const [br, gz] = await Promise.all([
    brotli(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY, [zlib.BROTLI_PARAM_SIZE_HINT]: data.byteLength } }),
    gzipAsync(data, { level: zlib.Z_BEST_COMPRESSION }),
  ]);
  await Promise.all([
    br.byteLength < data.byteLength * 0.9 ? writeFile(`${path}.br`, br) : undefined,
    gz.byteLength < data.byteLength * 0.9 ? writeFile(`${path}.gz`, gz) : undefined,
  ]);
}

export default defineConfig({
  // The CSP meta tag is added to built pages only (dev needs Vite's inline scripts); see csp.ts.
  plugins: [
    react(),
    tailwindcss(),
    devFramePolicy(),
    contentSecurityPolicy({ apiUrl: process.env.VITE_API_URL, extraConnect: process.env.BOTYARD_CSP_CONNECT_SRC }),
    preloadFonts(),
    precompressAssets(),
  ],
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
