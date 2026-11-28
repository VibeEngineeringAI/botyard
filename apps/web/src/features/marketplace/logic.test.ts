import { describe, expect, it } from "vitest";
import {
  formView,
  memberView,
  versionChange,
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
  it("orders numeric pre-release identifiers numerically", () => {
    expect(compareVersions("2.0.0-beta.10", "2.0.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0-beta.2", "2.0.0-beta.10")).toBeLessThan(0);
    expect(compareVersions("2.0.0-beta.10", "2.0.0-beta.10")).toBe(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
    expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(compareVersions("1.0.0-alpha.beta", "1.0.0-beta")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc-1.2", "1.0.0-rc-1.10")).toBeLessThan(0);
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0);
    expect(compareVersions("2.0.0", "2.0.0-beta.10")).toBeGreaterThan(0);
    expect(compareVersions("v2.1", "2.0.0-beta.10")).toBeGreaterThan(0);
  });
  it("treats a newer numeric pre-release as an update everywhere", () => {
    const beta = install({ itemId: "x", version: "2.0.0-beta.2" });
    expect(hasUpdate("2.0.0-beta.10", beta)).toBe(true);
    expect(filterForTab([summary({ id: "x", version: "2.0.0-beta.10" })], "updates", new Map([["x", beta]])).map((i) => i.id)).toEqual(["x"]);
    expect(versionChange(detail({ id: "x", version: "2.0.0-beta.10", install: beta }))).toBe("update");
    expect(versionChange(detail({ id: "x", version: "2.0.0-beta.1", install: beta }))).toBe("rollback");
    expect(versionChange(detail({ id: "x", version: "2.0.0", install: beta }))).toBe("update");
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
    // Saved where it is required (GitHub); Other, installed fresh, only has it as optional: nothing to ask for.
    expect(rows[0]).toMatchObject({ saved: true, needed: false, usedBy: ["GitHub", "Other"], spec: { required: true } });
    expect(missingSecrets(rows, {})).toEqual([]);
  });

  it("asks for a shared secret when an install that requires it has none saved", () => {
    const bundle = detail({ id: "kit", type: "bundle", bundle: { items: ["a", "b"] } });
    const members = [
      detail({ id: "a", name: "A", secrets: [{ name: "TOKEN", label: "Token", required: false }], install: install({ itemId: "a", viaBundle: "kit", secretNames: ["TOKEN"] }) }),
      detail({ id: "b", name: "B", secrets: [{ name: "TOKEN", label: "Token", required: true }] }),
    ];
    const rows = secretRows(bundle, members);
    expect(rows[0]).toMatchObject({ saved: false, needed: true, spec: { required: true } });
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

describe("versions", () => {
  const installed = { version: "1.0.0", secrets: [], bundle: { items: ["old"] } };
  it("tells an update from a rollback, and ignores bot-created skills", () => {
    expect(versionChange(detail({ id: "x", version: "2.0.0", install: install({ itemId: "x" }) }))).toBe("update");
    expect(versionChange(detail({ id: "x", version: "0.9.0", install: install({ itemId: "x" }) }))).toBe("rollback");
    expect(versionChange(detail({ id: "x", version: "1.0", install: install({ itemId: "x" }) }))).toBe("change");
    expect(versionChange(detail({ id: "x", install: install({ itemId: "x" }) }))).toBeNull();
    expect(versionChange(detail({ id: "x", version: "2.0.0" }))).toBeNull();
    expect(versionChange(detail({ id: "x", version: "2.0.0", source: "workspace:bots", install: install({ itemId: "x" }) }))).toBeNull();
  });

  it("uses the installed manifest unless switching to the catalog", () => {
    const kit = detail({ id: "kit", type: "bundle", version: "2.0.0", bundle: { items: ["new"] }, install: install({ itemId: "kit" }), installed });
    expect(formView(kit, false)).toMatchObject({ version: "1.0.0", bundle: { items: ["old"] } });
    expect(formView(kit, true)).toMatchObject({ version: "2.0.0", bundle: { items: ["new"] } });
    // No readable snapshot: the catalog entry is all there is (the server refuses the save in that case).
    expect(formView({ ...kit, installed: undefined }, false).version).toBe("2.0.0");
  });

  it("moves only members the bundle owns, and only on an explicit change", () => {
    const member = (viaBundle?: string) =>
      detail({ id: "m", version: "2.0.0", install: install({ itemId: "m", ...(viaBundle ? { viaBundle } : {}) }), installed: { version: "1.0.0", secrets: [] } });
    expect(memberView(member("kit"), "kit", false).version).toBe("1.0.0");
    expect(memberView(member("kit"), "kit", true).version).toBe("2.0.0");
    // Republished at the installed version: the server keeps the installed copy, so the form does too.
    const republished = detail({ id: "m", install: install({ itemId: "m", viaBundle: "kit" }), secrets: [{ name: "NEW", label: "New", required: true }], installed: { version: "1.0.0", secrets: [] } });
    expect(memberView(republished, "kit", true).secrets).toEqual([]);
    expect(memberView(member("other"), "kit", true).version).toBe("1.0.0");
    expect(memberView(member(), "kit", true).version).toBe("1.0.0");
    expect(memberView(detail({ id: "m", version: "2.0.0" }), "kit", false).version).toBe("2.0.0");
  });
});
