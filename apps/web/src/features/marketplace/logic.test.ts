import { describe, expect, it } from "vitest";
import {
  categoriesOf,
  categoryLabel,
  compareVersions,
  filterForTab,
  hasUpdate,
  installedLabel,
  missingSecrets,
  parseBrowseSearch,
  secretRows,
  toInstallInput,
} from "./logic.ts";
import { detail, install, summary } from "./testkit.ts";

describe("versions", () => {
  it("compares numerically, with pre-releases before the release", () => {
    expect(compareVersions("1.10.0", "1.9.2")).toBeGreaterThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("v2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("2.0.0-beta.1", "2.0.0")).toBeLessThan(0);
  });
  it("offers an update only when the catalog is newer than the install", () => {
    expect(hasUpdate("1.1.0", install({ itemId: "x", version: "1.0.0" }))).toBe(true);
    expect(hasUpdate("1.0.0", install({ itemId: "x", version: "1.0.0" }))).toBe(false);
    expect(hasUpdate("1.0.0", install({ itemId: "x", version: "1.2.0" }))).toBe(false);
    expect(hasUpdate("1.1.0", undefined)).toBe(false);
  });
});

describe("browse filters", () => {
  it("drops unknown search params and defaults", () => {
    expect(parseBrowseSearch({ tab: "all", q: "  ", category: "" })).toEqual({});
    expect(parseBrowseSearch({ tab: "mcp", q: "git", category: "engineering", junk: 1 })).toEqual({ tab: "mcp", q: "git", category: "engineering" });
    expect(parseBrowseSearch({ tab: "nope" })).toEqual({});
  });
  it("builds category chips from the items, most used first", () => {
    const items = [summary({ id: "a", categories: ["writing", "engineering"] }), summary({ id: "b", categories: ["Engineering"] })];
    expect(categoriesOf(items)).toEqual(["engineering", "writing"]);
    expect(categoryLabel("developer-tools")).toBe("Developer tools");
  });
  it("filters Installed and Updates on the client", () => {
    const items = [summary({ id: "a", installedOn: "all", version: "1.1.0" }), summary({ id: "b" }), summary({ id: "c", installedOn: ["bot_x"] })];
    const installs = new Map([["a", install({ itemId: "a", version: "1.0.0" })], ["c", install({ itemId: "c" })]]);
    expect(filterForTab(items, "installed", installs).map((i) => i.id)).toEqual(["a", "c"]);
    expect(filterForTab(items, "updates", installs).map((i) => i.id)).toEqual(["a"]);
  });
  it("describes where an item is installed", () => {
    expect(installedLabel("all")).toBe("Installed on all bots");
    expect(installedLabel(["a"])).toBe("Installed on 1 bot");
    expect(installedLabel(["a", "b"])).toBe("Installed on 2 bots");
    expect(installedLabel(null)).toBeNull();
  });
});

describe("install form", () => {
  it("leaves blank secrets out so the server keeps the saved value", () => {
    expect(toInstallInput({ target: "all", botIds: ["bot_x"], secrets: { A: "", B: "v" } })).toEqual({ botIds: "all", secrets: { B: "v" } });
    expect(toInstallInput({ target: "some", botIds: ["b", "a", "b"], secrets: { A: "" } })).toEqual({ botIds: ["b", "a"] });
  });

  it("asks for a bundle's member secrets, skipping members installed on their own", () => {
    const token = { name: "TOKEN", label: "Token", required: true };
    const bundle = detail({ id: "kit", type: "bundle", bundle: { items: ["gh", "own", "other"] } });
    const members = [
      detail({ id: "gh", name: "GitHub", type: "mcp", secrets: [token], install: install({ itemId: "gh", viaBundle: "kit", secretNames: ["TOKEN"] }) }),
      detail({ id: "own", name: "Own", type: "mcp", secrets: [{ name: "OWN", label: "Own key", required: true }], install: install({ itemId: "own" }) }),
      detail({ id: "other", name: "Other", type: "mcp", secrets: [{ ...token, required: false }] }),
    ];
    const rows = secretRows(bundle, members);
    expect(rows.map((r) => r.spec.name)).toEqual(["TOKEN"]);
    // Saved for GitHub but not for Other, which the bundle will install fresh: still needed.
    expect(rows[0]).toMatchObject({ saved: false, usedBy: ["GitHub", "Other"], spec: { required: true } });
    expect(missingSecrets(rows, {}).map((s) => s.name)).toEqual(["TOKEN"]);
    expect(missingSecrets(rows, { TOKEN: "x" })).toEqual([]);
  });

  it("treats a saved required secret as satisfied", () => {
    const item = detail({ id: "gh", secrets: [{ name: "TOKEN", label: "Token", required: true }], install: install({ itemId: "gh", secretNames: ["TOKEN"] }) });
    const rows = secretRows(item);
    expect(rows[0]?.saved).toBe(true);
    expect(missingSecrets(rows, {})).toEqual([]);
  });
});
