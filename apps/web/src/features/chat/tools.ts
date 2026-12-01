import { ApiError } from "../../lib/api.ts";
import type { ChatPart } from "./types.ts";

/**
 * Tool parts as rendered in the thread. Tool names follow the chat module's
 * PROTOCOL.md; the patterns below also accept close variants so a renamed
 * tool degrades to the right block rather than the generic one.
 */
export type ToolKind = "command" | "file" | "message-bot" | "skill" | "mcp" | "creation" | "integration" | "lookup" | "library" | "memory" | "choices" | "setup" | "html" | "image" | "shared-file" | "browser" | "takeover" | "generic";

export interface ToolView {
  kind: ToolKind;
  name: string;
  toolCallId: string;
  state: string;
  input: Record<string, unknown>;
  output: unknown;
  errorText?: string;
  approval?: { id: string; approved?: boolean; reason?: string; requestReason?: string };
  /** Short hash of the server's cryptographic approval pin, echoed back on submit. */
  approvalHash?: string;
  title?: string;
}

export function isToolPart(p: ChatPart): boolean {
  return p.type === "dynamic-tool" || p.type.startsWith("tool-");
}

export function classifyTool(name: string, dynamic: boolean): ToolKind {
  const n = name.toLowerCase();
  if (n === "offer_choices") return "choices";
  if (n === "finish_setup") return "setup";
  if (n === "request_human_takeover") return "takeover";
  if (n.startsWith("browser_")) return "browser";
  if (n === "computer_show_image") return "image";
  if (n === "computer_share_file") return "shared-file";
  if (["create_skill", "create_routine", "create_webhook"].includes(n)) return "creation";
  // Adding tool servers and Marketplace items to the bot; always asks first.
  if (n === "register_mcp_server" || n === "install_marketplace_item") return "integration";
  // Read-only looks at the Marketplace and at what the bot has.
  if (n === "find_marketplace_items" || n === "list_integrations") return "lookup";
  if (n === "library_save" || n === "library_load" || n === "library_list" || n === "library_send") return "library";
  if (n === "memory_list" || n === "memory_search" || n === "memory_write" || n === "memory_delete") return "memory";
  if (n === "show_html") return "html";
  if (n.startsWith("mcp_") || n.startsWith("mcp__")) return "mcp";
  if (/^computer_(read|write)_file$/.test(n)) return "file";
  if (/^(computer[_.-]?)?(exec|run|run_?command|shell|bash|command|sh)$/.test(n) || /^computer[_.-]/.test(n)) return "command";
  if (/(message|ask|send_to|handoff|hand_off|delegate)[_-]?(bot|agent)|^(message|ask)_?(bot|agent)$/.test(n)) return "message-bot";
  if (/skill/.test(n)) return "skill";
  if (dynamic || n.includes("__")) return "mcp";
  return "generic";
}

export function toToolView(p: ChatPart): ToolView | null {
  if (!isToolPart(p)) return null;
  const raw = p as unknown as {
    type: string;
    toolName?: string;
    toolCallId: string;
    state: string;
    input?: unknown;
    output?: unknown;
    errorText?: string;
    approval?: ToolView["approval"];
    botyardApprovalHash?: string;
    title?: string;
  };
  const dynamic = raw.type === "dynamic-tool";
  const name = dynamic ? (raw.toolName ?? "tool") : raw.type.slice("tool-".length);
  const input = raw.input && typeof raw.input === "object" ? (raw.input as Record<string, unknown>) : {};
  return {
    kind: classifyTool(name, dynamic),
    name,
    toolCallId: raw.toolCallId,
    state: raw.state,
    input,
    output: raw.output,
    errorText: raw.errorText,
    approval: raw.approval,
    ...(typeof raw.botyardApprovalHash === "string" ? { approvalHash: raw.botyardApprovalHash } : {}),
    title: raw.title,
  };
}

export type ToolStatus = "running" | "done" | "error" | "awaiting-approval" | "denied";

export function toolStatus(v: ToolView): ToolStatus {
  switch (v.state) {
    case "output-available":
      return "done";
    case "output-error":
      return "error";
    case "output-denied":
      return "denied";
    case "approval-requested":
      return "awaiting-approval";
    case "approval-responded":
      return v.approval?.approved === false ? "denied" : "running";
    default:
      return "running";
  }
}

/**
 * Whether a call is the bot's working (a command, a file read, an MCP call) rather than something it shows or asks
 * the person. Working is left out of the thread unless this device asked to see it (lib/botActivity.ts). A call
 * that needed approval is never working: the person was asked about it, so they see how it ended.
 */
export function isActivity(v: ToolView): boolean {
  if (v.approval) return false;
  switch (v.kind) {
    case "choices":
    case "setup":
    case "takeover":
    case "html":
    case "integration":
      return false;
    // Shown for what they produce: the image, the file, a link to what was made.
    case "image":
    case "shared-file":
    case "creation":
      return toolStatus(v) !== "done";
    default:
      return true;
  }
}

/** The approvals route's answer when another tab or person decided first. */
export function isAlreadyAnswered(error: unknown): boolean {
  return error instanceof ApiError && error.code === "already_answered";
}

export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** "mcp_github__create_issue" -> { server: "github", tool: "create_issue" } */
export function splitMcpName(name: string): { server?: string; tool: string } {
  const parts = name.replace(/^mcp[_.-]+/, "").split("__").filter(Boolean);
  if (parts.length >= 2) return { server: parts[0], tool: parts.slice(1).join("__") };
  return { tool: name };
}

/**
 * Botyard data parts on stored messages (PROTOCOL.md §3):
 * `data-botyard-status` marks an answer that did not finish; `data-botyard-note` is a notice.
 */
export function botyardDataPart(p: ChatPart): { kind: "status"; reason: string; error?: string } | { kind: "note"; text: string } | null {
  const d = (p as { data?: Record<string, unknown> }).data ?? {};
  if (p.type === "data-botyard-status" && d.incomplete) return { kind: "status", reason: str(d.reason) ?? "error", error: str(d.error) };
  if (p.type === "data-botyard-note" && str(d.text)) return { kind: "note", text: d.text as string };
  if (p.type === "data-takeover" && str(d.message)) return { kind: "note", text: d.message as string };
  return null;
}
