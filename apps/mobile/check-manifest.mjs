import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const build = new URL("../web/dist/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", build), "utf8"));
const html = await readFile(new URL("index.html", build), "utf8");
assert.equal(manifest.display, "standalone");
assert.equal(manifest.start_url, "./");
assert.equal(manifest.scope, "./");
assert.equal(manifest.name, "Botyard");
assert.equal(manifest.short_name, "Botyard");
assert.match(html, /rel="manifest" href="(?:\.\/|\/)manifest\.webmanifest"/);
for (const purpose of ["any", "maskable"]) {
  for (const size of [192, 512]) {
    assert(manifest.icons.some(i => i.purpose === purpose && i.sizes === size + "x" + size));
  }
}
for (const icon of [...manifest.icons, { src: "icons/apple-touch-icon.png", sizes: "180x180" }]) {
  const png = await readFile(new URL(icon.src, build));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16) + "x" + png.readUInt32BE(20), icon.sizes);
  console.log(icon.src, icon.sizes);
}
