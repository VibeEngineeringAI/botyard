/**
 * Tool servers added from a chat: a bot's `register_mcp_server` tool puts a
 * new MCP item in the workspace's catalog (`ws#default` / `custom-item#<id>`),
 * then installs it like any other item. Unlike a bot-created skill, the item
 * and its install are separate records: anyone may install it on the bots they
 * manage with their own secrets, its secrets are entered on the item page (never
 * in chat), and the item can be removed once nothing has it installed.
 *
 * Only HTTP servers can be added this way, and their address goes through the
 * same check as a registry's (public https unless BOTYARD_MCP_ALLOW opens it).
 */
import { keys, MarketplaceItem, mayManage, type Bot, type DocumentStore, type TransactOp, type Viewer } from "@botyard/core";
import { HttpError, notFound } from "../../context.ts";
import { REVISION_KEY } from "./authored.ts";
import { isBotMcpId, parseItem } from "./validate.ts";

export const CUSTOM_SOURCE = "workspace:chat";
/** The secret a tool server's key is stored under. */
export const CUSTOM_SECRET = "API_KEY";

export interface CustomItemRecord {
  item: MarketplaceItem;
  /** The person whose request added it. They and admins may remove it. */
  createdBy: string;
  /** The bot that added it. */
  botId: string;
  createdAt: number;
}

export interface ToolServerInput {
  name: string;
  description: string;
  url: string;
  auth?: { header?: string | undefined; scheme: "bearer" | "plain"; label: string } | undefined;
}

/** Headers a tool server's key may not be sent in: they would change the request itself. */
const RESERVED_HEADERS = new Set(["host", "content-length", "content-type", "transfer-encoding", "connection", "accept", "cookie", "mcp-session-id", "mcp-protocol-version"]);

export function authHeaderProblem(header: string): string | null {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) return "A header name may only contain letters, digits and dashes.";
  if (RESERVED_HEADERS.has(header.toLowerCase())) return `The key cannot be sent in the ${header} header. Use Authorization or the header the server documents for its key.`;
  return null;
}

export function customToolServer(bot: Bot, userId: string, now: number, id: string, input: ToolServerInput): CustomItemRecord {
  const host = URL.parse(input.url)?.host ?? input.url;
  const header = input.auth ? (input.auth.header ?? "Authorization") : undefined;
  const headers: Record<string, string> = {};
  if (input.auth && header) headers[header] = input.auth.scheme === "bearer" ? `Bearer \${${CUSTOM_SECRET}}` : `\${${CUSTOM_SECRET}}`;
  const result = parseItem({
    id,
    type: "mcp",
    name: input.name,
    publisher: bot.name,
    description: input.description,
    version: "1.0.0",
    categories: ["Added in chat"],
    icon: { glyph: bot.glyph, color: bot.color },
    readme: `A tool server at ${host}, added from a chat with ${bot.name}.${header ? ` Its key is sent in the ${header} header.` : ""}`,
    permissions: [`Lets a bot use the tools the server at ${host} offers, and send it what those tools ask for.`],
    secrets: input.auth ? [{ name: CUSTOM_SECRET, label: input.auth.label, required: true }] : [],
    mcp: { transport: "http", url: input.url, headers },
    source: CUSTOM_SOURCE,
  });
  if (!result.ok) throw new HttpError(400, "invalid_request", `The tool server cannot be added: ${result.reason}`);
  return { item: result.item, createdBy: userId, botId: bot.id, createdAt: now };
}

/** The item of a stored record, or null when the record is not a well-formed chat-added item. */
export function readCustom(record: unknown, id: string): MarketplaceItem | null {
  if (!record || typeof record !== "object") return null;
  const result = parseItem((record as { item?: unknown }).item);
  if (!result.ok) return null;
  const item = result.item;
  if (item.id !== id || item.source !== CUSTOM_SOURCE || item.type !== "mcp" || item.mcp?.transport !== "http") return null;
  return item;
}

/** Operations that publish a new item, for the caller's own transaction in the workspace partition. */
export async function customPublishOps(docs: DocumentStore, record: CustomItemRecord): Promise<TransactOp[]> {
  const revision = await docs.get(keys.workspace, REVISION_KEY);
  return [
    { type: "put", sk: REVISION_KEY, data: {}, condition: revision ? { version: revision.version } : "absent" },
    { type: "put", sk: keys.customItem(record.item.id), data: record, condition: "absent" },
  ];
}

/**
 * Removes a chat-added item. Only while nothing has it installed: an install keeps its own copy, but the
 * item page is where its secrets are changed. The revision bump makes an install racing with this retry
 * and find the item gone.
 */
export async function removeCustom(docs: DocumentStore, itemId: string, viewer: Viewer): Promise<void> {
  // Other items come from the server or a registry, so there is nothing here to remove.
  if (!isBotMcpId(itemId)) throw notFound("Tool server added from a chat");
  const [doc, install, revision] = await Promise.all([
    docs.get<CustomItemRecord>(keys.workspace, keys.customItem(itemId)),
    docs.get(keys.workspace, keys.install(itemId)),
    docs.get(keys.workspace, REVISION_KEY),
  ]);
  const item = doc && readCustom(doc.data, itemId);
  if (!doc) throw notFound("Marketplace item");
  if (!mayManage(viewer, doc.data.createdBy)) throw new HttpError(403, "not_owner", "Only the person who added this tool server or an admin can remove it.");
  if (install) throw new HttpError(409, "installed", `Uninstall ${item?.name ?? "it"} first.`);
  await docs.transact(keys.workspace, [
    { type: "check", sk: keys.install(itemId), condition: "absent" },
    { type: "delete", sk: doc.sk, condition: { version: doc.version } },
    { type: "put", sk: REVISION_KEY, data: {}, condition: revision ? { version: revision.version } : "absent" },
  ]);
}
