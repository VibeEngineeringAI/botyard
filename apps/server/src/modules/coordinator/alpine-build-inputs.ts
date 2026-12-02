export const alpineBaseSha256 = "b7f5c84d35dbcb999a8b59e57928fc3411e5f153d7cbf8422dd8efee60da15af";
export const chromiumPackagesURL = new URL("./alpine-chromium.packages", import.meta.url);
export const chromiumInstalledSha256 = "c51b2c664a880f31cea0257b9ed21f2f14085b2e8419d605b60629ace929e8dc";
export const chromiumArchiveSha256 = "ccf6e3c8fd0aed6e04a37f68e466658e6c8dcf8b221c0881a1e0fb79115ea4af";
/**
 * The packages the builder installs into the read-only Alpine image, and the ones the boot
 * reconciler adds to a bot's own package database the first time its image offers them.
 * Adding one means refreshing the package lock and digests above (docs/RUNNING.md).
 */
export const basePackages = ["chromium", "chromium-headless-shell", "font-dejavu"] as const;
for (const name of basePackages) {
  // Both the builder and the reconciler put these names in shell scripts.
  if (!/^[a-z0-9][a-z0-9+._-]*$/.test(name)) throw new Error(`Invalid Alpine base package name: ${name}`);
}
