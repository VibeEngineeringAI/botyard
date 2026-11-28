export const alpineBaseSha256 = "bb9bed60c5d5418dc35b23ed69112882df7a7c5ae878490fc45a82fc5c28ffab";
export const chromiumPackagesURL = new URL("./alpine-chromium.packages", import.meta.url);
export const chromiumInstalledSha256 = "46ab1f6ee2e0d7f76420b47ff6ea1246346cee26cf73ff514f589e64b1cc4a5b";
export const chromiumArchiveSha256 = "5e7700911585f047d6a0ad6666760c4246a49bda157248390c09b0c24653fc5f";
/**
 * The packages the builder installs into the read-only Alpine image, and the ones the boot
 * reconciler adds to a bot's own package database the first time its image offers them.
 * Adding one means refreshing the package lock and digests above (docs/RUNNING.md).
 */
export const basePackages = ["chromium", "font-dejavu"] as const;
for (const name of basePackages) {
  // Both the builder and the reconciler put these names in shell scripts.
  if (!/^[a-z0-9][a-z0-9+._-]*$/.test(name)) throw new Error(`Invalid Alpine base package name: ${name}`);
}
