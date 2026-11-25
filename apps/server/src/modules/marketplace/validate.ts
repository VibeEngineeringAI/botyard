/**
 * Checks on marketplace items beyond the zod schema: the spec matches the
 * type, skill files are safe to copy into the object store, `${NAME}`
 * templates only name declared secrets. Used for built-in items, remote items
 * and again at install time.
 */
import { MarketplaceItem, type McpSpec } from "@botyard/core";

export const SKILL_LIMITS = {
  maxFiles: 50,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxPathChars: 200,
  maxDepth: 5,
} as const;

/** Bundles are written in one single-partition transaction with their members (MAX_TRANSACT_OPS = 25). */
export const MAX_BUNDLE_ITEMS = 20;

/** Versions become part of object keys, so they must be key-safe. */
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const TEMPLATE_PATTERN = /\$\{([A-Z][A-Z0-9_]{0,63})\}/g;

export type ItemResult = { ok: true; item: MarketplaceItem } | { ok: false; reason: string };

/** Returns why a skill file path is unsafe, or null when it is fine. */
export function skillPathProblem(path: string): string | null {
  if (path.length === 0 || path.length > SKILL_LIMITS.maxPathChars) return `File path "${path}" must be 1 to ${SKILL_LIMITS.maxPathChars} characters.`;
  if (path.startsWith("/") || path.includes("\\")) return `File path "${path}" must be relative and use forward slashes.`;
  const segments = path.split("/");
  if (segments.length > SKILL_LIMITS.maxDepth) return `File path "${path}" is nested more than ${SKILL_LIMITS.maxDepth} folders deep.`;
  for (const segment of segments) {
    if (segment === "." || segment === ".." || !SEGMENT_PATTERN.test(segment)) {
      return `File path "${path}" may only contain letters, digits, dots, dashes and underscores, with no "." or ".." parts.`;
    }
  }
  return null;
}

export interface FrontMatter {
  name: string;
  description: string;
  body: string;
}

/** Reads the `name` and `description` front matter of a SKILL.md. Supports plain and quoted single-line values. */
export function parseSkillMarkdown(text: string): FrontMatter | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return null;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!field) continue;
    let value = field[2]!.trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    fields[field[1]!] = value;
  }
  if (!fields.name || !fields.description) return null;
  return { name: fields.name, description: fields.description, body: text.slice(match[0].length).replace(/^\s+/, "") };
}

export function templateNames(spec: McpSpec): string[] {
  const values = spec.transport === "http" ? Object.values(spec.headers) : Object.values(spec.env);
  const names = new Set<string>();
  for (const value of values) for (const match of value.matchAll(TEMPLATE_PATTERN)) names.add(match[1]!);
  return [...names];
}

/** Replaces `${NAME}` with the secret's value; a secret with no value becomes an empty string. */
export function expandSpec(spec: McpSpec, secrets: Record<string, string>): McpSpec {
  const expand = (record: Record<string, string>) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value.replace(TEMPLATE_PATTERN, (_m, name: string) => secrets[name] ?? "")]));
  return spec.transport === "http" ? { ...spec, headers: expand(spec.headers) } : { ...spec, env: expand(spec.env) };
}

/** Problems with an already schema-valid item, in plain sentences. Empty when it is fine. */
export function itemProblems(item: MarketplaceItem): string[] {
  const problems: string[] = [];
  if (!VERSION_PATTERN.test(item.version)) problems.push(`Version "${item.version}" may only contain letters, digits, dots, dashes and underscores.`);
  if (!/^#[0-9a-fA-F]{6}$/.test(item.icon.color)) problems.push("Icon colour must look like #12ab34.");
  const secretNames = item.secrets.map((secret) => secret.name);
  if (new Set(secretNames).size !== secretNames.length) problems.push("Secret names must be unique.");

  const present = { skill: Boolean(item.skill), mcp: Boolean(item.mcp), bundle: Boolean(item.bundle) };
  for (const kind of ["skill", "mcp", "bundle"] as const) {
    if (kind === item.type && !present[kind]) problems.push(`A ${kind} item needs a "${kind}" section.`);
    if (kind !== item.type && present[kind]) problems.push(`A ${item.type} item must not have a "${kind}" section.`);
  }

  if (item.skill) {
    const files = item.skill.files;
    if (files.length > SKILL_LIMITS.maxFiles) problems.push(`A skill may have at most ${SKILL_LIMITS.maxFiles} files.`);
    const seen = new Set<string>();
    let total = 0;
    for (const file of files) {
      const problem = skillPathProblem(file.path);
      if (problem) problems.push(problem);
      if (seen.has(file.path)) problems.push(`File "${file.path}" appears twice.`);
      seen.add(file.path);
      const bytes = Buffer.byteLength(file.content, "utf8");
      total += bytes;
      if (bytes > SKILL_LIMITS.maxFileBytes) problems.push(`File "${file.path}" is larger than ${SKILL_LIMITS.maxFileBytes / 1024} KiB.`);
    }
    if (total > SKILL_LIMITS.maxTotalBytes) problems.push(`A skill's files may total at most ${SKILL_LIMITS.maxTotalBytes / 1024} KiB.`);
    const main = files.find((file) => file.path === "SKILL.md");
    if (!main) problems.push("A skill needs a SKILL.md file at its root.");
    else if (!parseSkillMarkdown(main.content)) problems.push("SKILL.md needs front matter with a name and a description.");
  }

  if (item.mcp) {
    const unknown = templateNames(item.mcp).filter((name) => !secretNames.includes(name));
    if (unknown.length) problems.push(`The server configuration uses secrets that are not declared: ${unknown.join(", ")}.`);
  }

  if (item.bundle) {
    if (item.bundle.items.length > MAX_BUNDLE_ITEMS) problems.push(`A bundle may hold at most ${MAX_BUNDLE_ITEMS} items.`);
    if (new Set(item.bundle.items).size !== item.bundle.items.length) problems.push("A bundle lists the same item twice.");
    if (item.bundle.items.includes(item.id)) problems.push("A bundle cannot contain itself.");
  }
  return problems;
}

/** Parses untrusted input into an item, or explains why it is not one. */
export function parseItem(input: unknown): ItemResult {
  const parsed = MarketplaceItem.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { ok: false, reason: `${where}${issue?.message ?? "invalid item"}` };
  }
  const problems = itemProblems(parsed.data);
  return problems.length ? { ok: false, reason: problems.join(" ") } : { ok: true, item: parsed.data };
}

/** Bundle members must exist in the same catalog and must not be bundles themselves. */
export function bundleProblems(item: MarketplaceItem, lookup: (id: string) => MarketplaceItem | undefined): string[] {
  if (!item.bundle) return [];
  const problems: string[] = [];
  for (const id of item.bundle.items) {
    const member = lookup(id);
    if (!member) problems.push(`Bundle item "${id}" is not in the catalog.`);
    else if (member.type === "bundle") problems.push(`Bundle item "${id}" is itself a bundle.`);
  }
  return problems;
}
