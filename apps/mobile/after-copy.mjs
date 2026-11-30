// Capacitor runs this hook for copy, sync and run. Only change the native copy.
import { glob, readFile, unlink, writeFile } from "node:fs/promises";
import { nativePage } from "./page.mjs";

const platform = process.env.CAPACITOR_PLATFORM_NAME;
if (platform !== "ios" && platform !== "android") process.exit(0);
const ios = platform === "ios";
const lan = JSON.parse(process.env.CAPACITOR_CONFIG).server.cleartext === true;
const root = ios ? "ios/App/App" : "android/app/src/main/assets";
for await (const map of glob(root + "/public/**/*.map")) await unlink(map);
const page = root + "/public/index.html";
const html = await readFile(page, "utf8");
await writeFile(page, nativePage(html, lan));

if (ios) {
  const base = await readFile(root + "/Info.plist", "utf8");
  const ats = lan ? "<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>" : "";
  await writeFile("ios/App/Info.generated.plist", base.replace(/<\/dict>\s*<\/plist>\s*$/, ats + "\n</dict>\n</plist>\n"));
}
