/** Pure helpers for the marketplace screens (no React, no fetch). */
import type { InstallInput, MarketplaceItemDetail, MarketplaceItemSummary, MarketplaceItemType, PublicInstall, SecretSpec } from "@botyard/core";

export const BOT_SOURCE = "workspace:bots";
export const BUILTIN_SOURCE = "builtin";

/** The browse tabs. `installed` and `updates` filter on the client; the rest map to `?type=`. */
export type BrowseTab = "all" | "skill" | "mcp" | "bundle" | "installed" | "updates";
export const BROWSE_TABS: { key: Exclude<BrowseTab, "updates">; label: string }[] = [
  { key: "all", label: "All" },
  { key: "skill", label: "Skills" },
  { key: "mcp", label: "MCP servers" },
  { key: "bundle", label: "Bundles" },
  { key: "installed", label: "Installed" },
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
  return source !== BUILTIN_SOURCE && source !== BOT_SOURCE;
}

/** "Installed on all bots" / "Installed on 2 bots", or null when not installed. */
export function installedLabel(installedOn: "all" | string[] | null | undefined): string | null {
  if (!installedOn) return null;
  if (installedOn === "all") return "Installed on all bots";
  return `Installed on ${installedOn.length} ${installedOn.length === 1 ? "bot" : "bots"}`;
}

/**
 * Compares dotted versions numerically ("1.10.0" > "1.9.2"); a pre-release
 * suffix sorts before the plain release. Returns <0, 0 or >0.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [main = "", pre] = v.trim().replace(/^v/i, "").split("-", 2);
    return { parts: main.split(".").map((p) => Number.parseInt(p, 10) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre);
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
  return rows.filter((r) => r.spec.required && !r.saved && !typed[r.spec.name]?.trim()).map((r) => r.spec);
}

/** The PUT body. Blank secret fields are left out, so the server keeps the stored value. */
export function toInstallInput(form: InstallFormState): InstallInput {
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(form.secrets)) if (value !== "") secrets[name] = value;
  const input: InstallInput = { botIds: form.target === "all" ? "all" : [...new Set(form.botIds)] };
  if (Object.keys(secrets).length) input.secrets = secrets;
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
  /** A value is stored for every install that needs it, so leaving the field empty is fine. */
  saved: boolean;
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
 */
export function secretRows(item: DetailLike, members: DetailLike[] = []): SecretRow[] {
  const sources: { owner: DetailLike; isMember: boolean }[] = [{ owner: item, isMember: false }];
  if (item.type === "bundle") for (const m of membersManagedByBundle(members)) sources.push({ owner: m, isMember: true });
  const rows = new Map<string, SecretRow>();
  for (const { owner, isMember } of sources) {
    const savedHere = new Set(owner.install?.secretNames ?? []);
    for (const spec of owner.secrets) {
      const row = rows.get(spec.name);
      if (!row) {
        rows.set(spec.name, { spec, saved: savedHere.has(spec.name), usedBy: isMember ? [owner.name] : [] });
      } else {
        row.spec = { ...row.spec, required: row.spec.required || spec.required };
        row.saved = row.saved && savedHere.has(spec.name);
        if (isMember) row.usedBy.push(owner.name);
      }
    }
  }
  return [...rows.values()];
}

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
