import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each(["android", "ios"])("removes only the copied maps on %s", async (platform) => {
  const cwd = await mkdtemp(join(tmpdir(), "botyard-copy-"));
  const root = join(cwd, platform === "android" ? "android/app/src/main/assets" : "ios/App/App");
  const assets = join(root, "public/assets");
  try {
    await mkdir(assets, { recursive: true });
    await writeFile(join(root, "Info.plist"), "<plist><dict></dict></plist>");
    await writeFile(join(root, "public/index.html"), '<head><meta http-equiv="Content-Security-Policy" content="default-src self"></head>');
    await writeFile(join(assets, "entry.js.map"), "sources");
    await writeFile(join(assets, "entry.js"), "code");
    await writeFile(join(root, "other.map"), "outside");
    execFileSync(process.execPath, [fileURLToPath(new URL("./after-copy.mjs", import.meta.url))], {
      cwd, env: { ...process.env, CAPACITOR_PLATFORM_NAME: platform, CAPACITOR_CONFIG: '{"server":{}}' },
    });
    expect(await readdir(assets)).toEqual(["entry.js"]);
    expect(await readFile(join(root, "other.map"), "utf8")).toBe("outside");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
