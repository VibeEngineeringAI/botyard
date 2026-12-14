import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { IndexHtmlTransformContext, ResolvedConfig } from "vite";
import { PRECOMPRESS, precompressFile, preloadFonts } from "./vite.config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("precompressFile", () => {
  it("writes brotli and gzip variants that decode to the file, and skips small files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botyard-precompress-"));
    dirs.push(dir);
    const big = join(dir, "app-abc.js");
    const text = 'export const greeting = "hello";\n'.repeat(200);
    writeFileSync(big, text);
    const small = join(dir, "tiny-abc.js");
    writeFileSync(small, "export {};");
    await precompressFile(big);
    await precompressFile(small);
    expect(brotliDecompressSync(readFileSync(`${big}.br`)).toString()).toBe(text);
    expect(gunzipSync(readFileSync(`${big}.gz`)).toString()).toBe(text);
    expect(existsSync(`${small}.br`) || existsSync(`${small}.gz`)).toBe(false);
  });

  it("only takes text assets", () => {
    for (const name of ["assets/a.js", "assets/a.css", "assets/a.svg", "assets/a.json", "assets/a.wasm"]) expect(PRECOMPRESS.test(name), name).toBe(true);
    for (const name of ["assets/a.woff2", "assets/a.png", "assets/a.js.map", "assets/a.js.br"]) expect(PRECOMPRESS.test(name), name).toBe(false);
  });
});

describe("preloadFonts", () => {
  const run = (base: string, files: string[]) => {
    const plugin = preloadFonts(["inter-latin-wght-normal"]);
    (plugin.configResolved as (c: ResolvedConfig) => void)({ base } as ResolvedConfig);
    const hook = plugin.transformIndexHtml as { handler: (html: string, ctx: IndexHtmlTransformContext) => unknown };
    const bundle = Object.fromEntries(files.map((f) => [f, {}]));
    return hook.handler("", { bundle } as unknown as IndexHtmlTransformContext);
  };

  it("preloads the Latin file of each font, in CORS mode, under the build's base", () => {
    const files = ["assets/inter-latin-ext-wght-normal-AAA.woff2", "assets/inter-latin-wght-normal-BBB.woff2"];
    expect(run("/", files)).toEqual([
      { tag: "link", attrs: { rel: "preload", href: "/assets/inter-latin-wght-normal-BBB.woff2", as: "font", type: "font/woff2", crossorigin: true }, injectTo: "head" },
    ]);
    expect((run("./", files) as { attrs: { href: string } }[])[0]!.attrs.href).toBe("./assets/inter-latin-wght-normal-BBB.woff2");
  });

  it("fails the build when a font is no longer in it", () => {
    expect(() => run("/", ["assets/inter-latin-ext-wght-normal-AAA.woff2"])).toThrow(/not in the build/);
  });
});
