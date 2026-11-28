// Deletes Alpine Chromium images that earlier builds left in the unkernel cache.
// Run from the repository root as the server user, with the server's UNKERNEL_CACHE_DIR:
//   node apps/server/src/modules/coordinator/prune-alpine-images.ts [--dry-run]
import { pruneChromiumImages } from "./alpine-image.ts";

const args = process.argv.slice(2);
if (args.some(arg => arg !== "--dry-run")) throw new Error("The only option is --dry-run.");
const dryRun = args.includes("--dry-run");
const { current, removed, inUse } = await pruneChromiumImages({ dryRun });
console.log(`Current image: ${current}`);
for (const path of removed) console.log(`${dryRun ? "Would remove" : "Removed"}: ${path}`);
for (const path of inUse) console.log(`Kept, still open by a running computer: ${path}`);
if (!removed.length && !inUse.length) console.log("No earlier images to remove.");
