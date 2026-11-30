/** Pure helpers for the marketplace screens (no React, no fetch). */
import type { InstallInput, MarketplaceItemDetail, MarketplaceItemSummary, MarketplaceItemType, McpSpec, PublicInstall, SecretSpec } from "@botyard/core";

export const BOT_SOURCE = "workspace:bots";
export const BUILTIN_SOURCE = "builtin";
/** Tool servers a bot registered from a chat (`register_mcp_server`); ids start with `bot-mcp-`. */
export const CHAT_SOURCE = "workspace:chat";

/** The browse tabs. `installed` and `updates` filter on the client; the rest map to `?type=`. */
export type BrowseTab = "all" | "skill" | "mcp" | "bundle" | "installed" | "updates";
export const BROWSE_TABS: { key: BrowseTab; label: string }[] = [
  { key: "all", label: "All" },
  { key: "skill", label: "Skills" },
  { key: "mcp", label: "MCP servers" },
  { key: "bundle", label: "Bundles" },
  { key: "installed", label: "Installed" },
  { key: "updates", label: "Updates" },
];

export interface BrowseSearch {
  tab?: BrowseTab;
  q?: string;
  category?: string;
}

const TABS = new Set<string>(["all", "skill", "mcp", "bundle", "installed", "updates"]);

/** `validateSearch` for /marketplace/$itemId: `?install=true` opens the install sheet on arrival. */
export function parseItemSearch(raw: Record<string, unknown>): { install?: boolean } {
  return raw.install === true || raw.install === "true" ? { install: true } : {};
}

/** `validateSearch` for /marketplace: keeps only known keys and drops defaults so URLs stay short. */
export function parseBrowseSearch(raw: Record<string, unknown>): BrowseSearch {
  const out: BrowseSearch = {};
  if (typeof raw.tab === "string" && TABS.has(raw.tab) && raw.tab !== "all") out.tab = raw.tab as BrowseTab;
  if (typeof raw.q === "string" && raw.q.trim()) out.q = raw.q.slice(0, 200);
  if (typeof raw.category === "string" && raw.category) out.category = raw.category.slice(0, 64);
  return out;
}

export function tabType(tab: BrowseTab): MarketplaceItemType | undefined {
  return tab === "skill" || tab === "mcp" || tab === "bundle" ? tab : undefined;
}

export const typeLabel: Record<MarketplaceItemType, string> = { skill: "Skill", mcp: "MCP server", bundle: "Bundle" };

/** "developer-tools" -> "Developer tools". */
export function categoryLabel(slug: string): string {
  const words = slug.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Distinct categories across items, most used first, then alphabetical. */
export function categoriesOf(items: Pick<MarketplaceItemSummary, "categories">[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) for (const c of new Set(item.categories.map((x) => x.toLowerCase()))) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c);
}

export function isRemote(source: string): boolean {
  return source !== BUILTIN_SOURCE && source !== BOT_SOURCE && source !== CHAT_SOURCE;
}

/** "Installed on all bots" / "Installed on 2 bots", or null when not installed. */
export function installedLabel(installedOn: "all" | string[] | null | undefined): string | null {
  if (!installedOn) return null;
  if (installedOn === "all") return "Installed on all bots";
  return `Installed on ${installedOn.length} ${installedOn.length === 1 ? "bot" : "bots"}`;
}

/**
 * Compares dotted versions numerically ("1.10.0" > "1.9.2"; "1.0" = "1.0.0"; a leading "v" and "+build" metadata
 * are ignored). A pre-release sorts before its release, and pre-releases compare by dot-separated identifier:
 * numeric ones numerically ("beta.10" > "beta.2"), numeric before alphanumeric, more identifiers after fewer.
 * Returns <0, 0 or >0.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const plain = v.trim().replace(/^v/i, "").split("+", 1)[0]!;
    const dash = plain.indexOf("-");
    const main = dash < 0 ? plain : plain.slice(0, dash);
    return { parts: main.split(".").map((p) => Number.parseInt(p, 10) || 0), pre: dash < 0 ? undefined : plain.slice(dash + 1).split(".") };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  const numeric = /^\d+$/;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = numeric.test(p);
    const qn = numeric.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return d;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

export function hasUpdate(catalogVersion: string, install: Pick<PublicInstall, "version"> | undefined | null): boolean {
  return !!install && compareVersions(catalogVersion, install.version) > 0;
}

/** Filters a server result by the client-side tabs. */
export function filterForTab(items: MarketplaceItemSummary[], tab: BrowseTab, installs: Map<string, PublicInstall>): MarketplaceItemSummary[] {
  if (tab === "installed") return items.filter((i) => i.installedOn !== null);
  if (tab === "updates") return items.filter((i) => hasUpdate(i.version, installs.get(i.id)));
  return items;
}

// --- Install form -------------------------------------------------------------

export interface InstallFormState {
  target: "all" | "some";
  botIds: string[];
  /** Typed secret values; an empty string means "leave as is". */
  secrets: Record<string, string>;
}

export function initialForm(install: PublicInstall | undefined): InstallFormState {
  if (!install) return { target: "all", botIds: [], secrets: {} };
  return install.botIds === "all" ? { target: "all", botIds: [], secrets: {} } : { target: "some", botIds: [...install.botIds], secrets: {} };
}

/**
 * Required secrets that are neither saved nor typed. The server is the
 * authority; this only lets the form say so before sending.
 */
export function missingSecrets(rows: SecretRow[], typed: Record<string, string>): SecretSpec[] {
  return rows.filter((r) => r.needed && !typed[r.spec.name]?.trim()).map((r) => r.spec);
}

/**
 * PUT /api/installs/:itemId body. `version` (not in the core InstallInput yet) names the catalog version to install;
 * leaving it out keeps an existing install at the manifest it was installed with.
 */
export type InstallRequest = InstallInput & { version?: string };

/** The PUT body. Blank secret fields are left out, so the server keeps the stored value. */
export function toInstallInput(form: InstallFormState, version?: string): InstallRequest {
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(form.secrets)) if (value !== "") secrets[name] = value;
  const input: InstallRequest = { botIds: form.target === "all" ? "all" : [...new Set(form.botIds)] };
  if (Object.keys(secrets).length) input.secrets = secrets;
  if (version !== undefined) input.version = version;
  return input;
}

/** "Atlas", "Atlas and Wren", "Atlas, Juno and Wren". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// --- Secrets and bundles --------------------------------------------------------

type DetailLike = Pick<MarketplaceItemDetail, "id" | "name" | "type" | "secrets" | "install">;

export interface SecretRow {
  spec: SecretSpec;
  /** A value is stored wherever one is needed, so leaving the field empty is fine. */
  saved: boolean;
  /** Some install that requires it has no stored value: the form must ask for one. */
  needed: boolean;
  /** Names of the bundle members that use it (bundles only). */
  usedBy: string[];
}

/** Bundle members the bundle will install or update, i.e. not ones already installed on their own. */
export function membersManagedByBundle<T extends DetailLike>(members: T[]): T[] {
  return members.filter((m) => !m.install || m.install.viaBundle !== undefined);
}

/**
 * The secret fields for an item's install form. For a bundle the server
 * passes the values on to its members, so their secrets are asked here too.
 * A shared name is required when any of them requires it, but only one that
 * requires it and has no stored value makes the field necessary.
 */
export function secretRows(item: DetailLike, members: DetailLike[] = []): SecretRow[] {
  const sources: { owner: DetailLike; isMember: boolean }[] = [{ owner: item, isMember: false }];
  if (item.type === "bundle") for (const m of membersManagedByBundle(members)) sources.push({ owner: m, isMember: true });
  const rows = new Map<string, SecretRow & { anySaved: boolean }>();
  for (const { owner, isMember } of sources) {
    const savedHere = new Set(owner.install?.secretNames ?? []);
    for (const spec of owner.secrets) {
      let row = rows.get(spec.name);
      if (!row) {
        row = { spec, saved: false, needed: false, anySaved: false, usedBy: [] };
        rows.set(spec.name, row);
      } else {
        row.spec = { ...row.spec, required: row.spec.required || spec.required };
      }
      if (savedHere.has(spec.name)) row.anySaved = true;
      else if (spec.required) row.needed = true;
      if (isMember) row.usedBy.push(owner.name);
    }
  }
  return [...rows.values()].map(({ anySaved, ...row }) => ({ ...row, saved: anySaved && !row.needed }));
}

// --- Installed manifests and version changes ---------------------------------------

/** What an install was made from, sent with item details next to the catalog entry (not in the core contract yet). */
export interface InstalledManifest {
  version: string;
  secrets: SecretSpec[];
  bundle?: { items: string[] };
  mcp?: McpSpec;
}
/** Where an item registered from a chat came from, and whether this viewer may remove it (its creator or an admin). */
export type CustomOrigin = NonNullable<MarketplaceItemDetail["custom"]>;

export type ItemDetail = MarketplaceItemDetail & { installed?: InstalledManifest };

/** How the catalog's version differs from the installed one, or null when it does not (or nothing is installed). */
export function versionChange(item: Pick<ItemDetail, "version" | "install" | "source">): "update" | "rollback" | "change" | null {
  if (!item.install || item.source === BOT_SOURCE || item.version === item.install.version) return null;
  const order = compareVersions(item.version, item.install.version);
  return order > 0 ? "update" : order < 0 ? "rollback" : "change";
}

export function versionActionLabel(change: "update" | "rollback" | "change", version: string): string {
  return `${change === "update" ? "Update to" : change === "rollback" ? "Roll back to" : "Switch to"} v${version}`;
}

/**
 * The item as the form should treat it. An existing install keeps the manifest it was installed with until the
 * person picks the catalog's version, so its fields come from that manifest, even when the catalog republished the
 * same version with different contents.
 */
export function formView(item: ItemDetail, switching: boolean): ItemDetail {
  if (!item.install || switching || !item.installed) return item;
  const { installed } = item;
  const { bundle: _bundle, mcp: _mcp, ...rest } = item;
  return { ...rest, version: installed.version, secrets: installed.secrets, ...(installed.bundle ? { bundle: installed.bundle } : {}), ...(installed.mcp ? { mcp: installed.mcp } : {}) };
}

/**
 * A bundle member as the bundle's save will treat it (mirrors the server): a member that is not installed yet comes
 * from the catalog; one the bundle owns moves to the catalog only with an explicit version change of the bundle;
 * anything else keeps its installed manifest.
 */
export function memberView(member: ItemDetail, bundleId: string, switching: boolean): ItemDetail {
  // Same version in the catalog: the server keeps the installed copy even if it was republished.
  const moves = !member.install || (switching && member.install.viaBundle === bundleId && member.install.version !== member.version);
  return formView(member, moves);
}

/** Bundle member details as loaded: `missing` are ids the catalog no longer has (404). */
export type MemberState =
  | { status: "pending" }
  | { status: "error"; error: unknown; retry: () => void }
  | { status: "ready"; byId: Map<string, ItemDetail>; missing: string[] };

/**
 * Does installing this run a process on the Botyard server itself? Such items
 * (`mcp.runsOn: "host"`, or a bundle containing one) can only be installed by an admin.
 */
export function runsOnHost(item: Pick<MarketplaceItemDetail, "mcp">, members?: Pick<MarketplaceItemDetail, "mcp">[]): boolean {
  const onHost = (i: Pick<MarketplaceItemDetail, "mcp">) => i.mcp?.transport === "stdio" && i.mcp.runsOn === "host";
  return onHost(item) || (members ?? []).some(onHost);
}

// --- Grants: what puts an item on bots ------------------------------------------
// Computed by the server from the installed records and bundle snapshots
// (`GET /api/installs/:itemId/grants`, apps/server/src/modules/marketplace/index.ts).

export type BotList = "all" | string[];

/** One install record that puts an item on bots: its own install, or an installed bundle containing it. */
export interface Grant {
  kind: "direct" | "bundle";
  bundleId?: string;
  botIds: BotList;
  installedBy?: string;
}

/** What uninstalling would do to one item. `after` null: the item is gone. */
export interface RemovalEffect {
  itemId: string;
  type: MarketplaceItemType;
  before: BotList;
  after: BotList | null;
  grantsAfter: Grant[];
  secretsKept: string[];
  secretsDeleted: string[];
}

export type RemovalPreview = { allowed: true; effects: RemovalEffect[] } | { allowed: false; code: string; message: string };

export interface InstallGrants {
  install: PublicInstall;
  grants: Grant[];
  reach: BotList;
  uninstall: RemovalPreview;
  names: Record<string, string>;
  /** Ids among `names` no longer in the catalog: they can be uninstalled but not changed. */
  delisted?: string[];
}

export function botsLabel(bots: BotList, name: (id: string) => string): string {
  if (bots === "all") return "all bots";
  return bots.length ? joinNames(bots.map(name)) : "no bots";
}

/** Does this bot list cover the bot? */
export function covers(bots: BotList, botId: string): boolean {
  return bots === "all" || bots.includes(botId);
}

/** Which bots lose an item going from `before` to `after` (null: gone), as words; null when none do. */
export function lostLabel(before: BotList, after: BotList | null, name: (id: string) => string): string | null {
  if (after === null) return botsLabel(before, name);
  if (after === "all") return null;
  if (before === "all") return after.length ? `every bot except ${joinNames(after.map(name))}, including bots added later,` : "all bots";
  const lost = before.filter((id) => !after.includes(id));
  return lost.length ? joinNames(lost.map(name)) : null;
}

/** "its own install", "the Ops kit bundle", "its own install and the Ops kit and Dev kit bundles". */
export function grantSources(grants: Grant[], names: Record<string, string>): string {
  const bundles = grants.flatMap((g) => (g.kind === "bundle" && g.bundleId ? [names[g.bundleId] ?? g.bundleId] : []));
  const parts = [grants.some((g) => g.kind === "direct") ? "its own install" : "", bundles.length ? `the ${joinNames(bundles)} ${bundles.length === 1 ? "bundle" : "bundles"}` : ""];
  return parts.filter(Boolean).join(" and ");
}

/** Lists secret names for a sentence: "EXAMPLE_KEY", "A and B". */
export function secretList(names: string[]): string {
  return joinNames([...names].sort());
}
