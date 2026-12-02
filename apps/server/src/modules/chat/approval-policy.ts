/**
 * Deterministic, fail-closed approval policy evaluation and cryptographic tool-call pinning.
 *
 * Explicit shell-isolation scope boundary:
 * `computer_exec` is intentionally gated at the simple tool-name level (via `requireApprovalFor`,
 * `{ kind: "always" }` rules, or `"guarded"` / `"strict"` profiles). We deliberately do NOT build
 * fragile shell-command-prefix regexes to classify `computer_exec` commands as "read-only";
 * shell isolation is handled out-of-band.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createSecrets, parseSignature, type SecretKeyring } from "../../lib/secrets.ts";
import { posix } from "node:path";
import {
  canonicalJson,
  type ApprovalAction,
  type ApprovalCondition,
  type ApprovalProfile,
  type ApprovalRule,
  type ApprovalSource,
  type Bot,
  type HumanTakeoverRequest,
  type PendingActionKind,
  type PendingApprovalCall,
} from "@botyard/core";

export type EvaluationScope = "interactive" | "background" | "webhook";

export interface PolicyEvaluationContext {
  scope: EvaluationScope;
  profile: ApprovalProfile;
  alwaysApproved: readonly string[];
  /**
   * The turn runs in a conversation several people write into (a group chat). What the bot reads there is
   * not only from the person it is answering, so changes to memory other people rely on wait for approval.
   */
  multiParty?: boolean;
}

export interface PolicyDecision {
  action: "ask" | "deny" | "allow";
  reason?: string;
}

/** Tool-name-level set gated under the `"guarded"` profile. */
const GUARDED_TOOLS = new Set(["computer_exec", "computer_write_file", "message_bot", "memory_write", "memory_delete"]);

/** Memory mutation tools gated in all unattended/webhook runs unless explicitly allowed. */
const MEMORY_MUTATION_TOOLS = new Set(["memory_write", "memory_delete"]);

const SHARED_MEMORY_REASON = "Changing shared memory from a group chat needs approval, because other people's messages are part of this conversation.";

const recordOf = (input: unknown): Record<string, unknown> =>
  input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};

/**
 * Whether a memory tool call would change memory other people rely on (`bot` or `workspace`). Anything that
 * is not plainly the private `user` scope counts as shared, so a malformed call is not waved through.
 */
const mutatesSharedMemory = (toolName: string, input: unknown) =>
  MEMORY_MUTATION_TOOLS.has(toolName) && recordOf(input).scope !== "user";

const unattended = (scope: EvaluationScope) => scope === "background" || scope === "webhook";

/** Whether an `allow` rule lifts the default approval for memory changes in this run (see `evaluateToolApproval`). */
function memoryAllowedByRule(toolName: string, rules: readonly ApprovalRule[], scope: EvaluationScope): boolean {
  return rules.some(
    (rule) =>
      rule.action === "allow" &&
      rule.condition.kind === "always" &&
      matchesScope(rule.scope, scope) &&
      matchToolPattern(rule.tool, toolName) &&
      // As in `evaluateToolApproval`: a webhook run is only opened up by a rule written for webhooks.
      (scope !== "webhook" || rule.scope === "webhook"),
  );
}

/** Read-only browser tools exempt from default `"guarded"` and `"strict"` mutation gates. */
const READ_ONLY_BROWSER_TOOLS = new Set(["browser_snapshot", "browser_wait"]);

/** Tool-name-level set gated under the `"strict"` profile (plus every `mcp_*` and mutating `browser_*` tool). */
const STRICT_TOOLS = new Set([
  "computer_exec",
  "computer_write_file",
  "computer_read_file",
  "computer_update",
  "message_bot",
  "memory_write",
  "memory_delete",
]);

/** Verb tokens in MCP tool names (after `mcp_<server>__`) treated as mutating in `"guarded"` webhook runs. */
const MUTATING_MCP_VERBS = new Set([
  "create",
  "delete",
  "remove",
  "update",
  "send",
  "post",
  "push",
  "merge",
  "write",
  "exec",
  "run",
  "deploy",
  "modify",
  "edit",
  "patch",
  "put",
  "drop",
  "destroy",
  "revoke",
  "grant",
]);

/**
 * Linear-time `*` glob matcher with zero regex / zero ReDoS.
 * Only `*` acts as a wildcard; every other character is compared literally.
 */
export function matchToolPattern(pattern: string, toolName: string): boolean {
  let pi = 0;
  let ti = 0;
  let star = -1;
  let match = 0;
  while (ti < toolName.length) {
    if (pi < pattern.length && pattern[pi] === toolName[ti]) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      match = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

function matchesScope(ruleScope: ApprovalRule["scope"], scope: EvaluationScope): boolean {
  if (ruleScope === "all") return true;
  if (ruleScope === "background") return scope === "background" || scope === "webhook";
  return ruleScope === scope;
}

function normalizePosixPath(raw: string): string {
  const normalized = posix.normalize(raw.replaceAll("\\", "/"));
  if (normalized.length > 1 && normalized.endsWith("/")) return normalized.slice(0, -1);
  return normalized;
}

function collectUrlHosts(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || out.size >= 32 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = URL.parse(trimmed);
      if (parsed?.hostname) out.add(parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase());
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 32)) collectUrlHosts(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>).slice(0, 32)) {
      collectUrlHosts(entry, out, depth + 1);
    }
  }
}

function matchesCondition(condition: ApprovalCondition, input: unknown, action: ApprovalAction): boolean {
  if (condition.kind === "always") return true;
  const record = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  if (condition.kind === "path") {
    const rawPath = record.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return false;
    const normalized = normalizePosixPath(rawPath.trim());
    return condition.prefixes.some((prefix) => {
      const target = normalizePosixPath(prefix.trim());
      if (target === "/") return normalized.startsWith("/");
      return normalized === target || normalized.startsWith(`${target}/`);
    });
  }
  if (condition.kind === "mcp") {
    const hasArgValues = Boolean(condition.argValues && Object.keys(condition.argValues).length > 0);
    const hasUrlHosts = Boolean(condition.urlHosts && condition.urlHosts.length > 0);
    if (!hasArgValues && !hasUrlHosts) return true;
    if (hasArgValues) {
      for (const [key, allowed] of Object.entries(condition.argValues!)) {
        const val = record[key];
        if (val === undefined || val === null) return false;
        if (!allowed.includes(String(val))) return false;
      }
    }
    if (hasUrlHosts) {
      const hosts = new Set<string>();
      collectUrlHosts(input, hosts);
      if (hosts.size === 0) return false;
      const targets = condition.urlHosts!.map((h) => h.trim().toLowerCase().replace(/^\.+|\.+$/g, ""));
      const hostMatches = (host: string) => targets.some((target) => host === target || host.endsWith(`.${target}`));
      // For allow rules, EVERY discovered URL host must match an allowed target; for ask/deny, ANY matching host triggers.
      if (action === "allow") {
        for (const host of hosts) {
          if (!hostMatches(host)) return false;
        }
      } else {
        let anyMatch = false;
        for (const host of hosts) {
          if (hostMatches(host)) {
            anyMatch = true;
            break;
          }
        }
        if (!anyMatch) return false;
      }
    }
    return true;
  }
  return false;
}

/** True when an MCP tool name looks mutating based on its verb tokens after `mcp_<server>__`. */
export function isMutatingMcpTool(toolName: string): boolean {
  if (!toolName.startsWith("mcp_")) return false;
  const sep = toolName.indexOf("__");
  if (sep < 0) return false;
  const actionPart = toolName.slice(sep + 2).toLowerCase();
  const tokens = actionPart.split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((token) => MUTATING_MCP_VERBS.has(token));
}

/** True when a `browser_*` tool performs navigation or page/tab mutation (fail-closed for unknown `browser_*` tools). */
export function isMutatingBrowserTool(toolName: string): boolean {
  return toolName.startsWith("browser_") && !READ_ONLY_BROWSER_TOOLS.has(toolName);
}

/**
 * Evaluates whether a tool call requires approval, is denied, or is allowed.
 * Strict fail-closed precedence:
 *   1. Platform invariants -> `"ask"` (cannot be weakened): `ALWAYS_APPROVED`, and changes to shared memory
 *      (`bot`, `workspace`) from a multi-party conversation. There an `allow` rule does not help: the point
 *      is that a participant who may not change that memory can word a message so the bot does it on a
 *      manager's or admin's turn, and only the approval shows that person what is about to be saved.
 *   2. Matching `"deny"` rules -> `"deny"`
 *   3. Matching `"ask"` rules or `bot.requireApprovalFor` -> `"ask"`
 *   4. Explicit matching `"allow"` rule -> skips profile defaults below
 *   5. Profile defaults (`"guarded"` / `"strict"` / `"bot_default"`)
 */
export function evaluateToolApproval(
  toolName: string,
  input: unknown,
  bot: Pick<Bot, "requireApprovalFor" | "approvalRules">,
  context: PolicyEvaluationContext,
): PolicyDecision {
  // Hard invariant: unattended and webhook runs can never mutate workspace memory (cannot be bypassed by allow rules).
  if (MEMORY_MUTATION_TOOLS.has(toolName) && unattended(context.scope) && recordOf(input).scope === "workspace") {
    return { action: "deny", reason: "Unattended runs cannot modify workspace memory." };
  }

  const rules = bot.approvalRules ?? [];
  let askMatch: ApprovalRule | undefined;
  let allowMatch: ApprovalRule | undefined;
  for (const rule of rules) {
    if (!matchesScope(rule.scope, context.scope)) continue;
    if (!matchToolPattern(rule.tool, toolName)) continue;
    if (!matchesCondition(rule.condition, input, rule.action)) continue;
    if (rule.action === "deny") {
      return { action: "deny", ...(rule.reason ? { reason: rule.reason } : {}) };
    }
    if (rule.action === "ask" && !askMatch) askMatch = rule;
    if (rule.action === "allow" && !allowMatch) allowMatch = rule;
  }

  // Platform invariants prevent "allow" (never weaken an explicit "deny" rule above).
  if (context.alwaysApproved.includes(toolName)) return { action: "ask" };
  if (context.multiParty && mutatesSharedMemory(toolName, input)) {
    return { action: "ask", reason: askMatch?.reason ?? SHARED_MEMORY_REASON };
  }

  if (askMatch) {
    return { action: "ask", ...(askMatch.reason ? { reason: askMatch.reason } : {}) };
  }
  if (bot.requireApprovalFor.includes(toolName)) {
    return { action: "ask" };
  }
  // In webhook scope, only an explicit webhook-scoped allow rule may bypass the guarded/strict webhook profile.
  if (allowMatch && (context.scope !== "webhook" || allowMatch.scope === "webhook")) {
    return { action: "allow" };
  }

  if (context.profile === "strict") {
    if (STRICT_TOOLS.has(toolName) || toolName.startsWith("mcp_") || isMutatingBrowserTool(toolName)) {
      return { action: "ask", reason: "Strict approval policy requires confirmation before running this tool." };
    }
    return { action: "allow" };
  }

  if (context.profile === "guarded") {
    if (GUARDED_TOOLS.has(toolName)) {
      return {
        action: "ask",
        reason:
          toolName === "message_bot"
            ? "Webhook runs require approval before messaging another bot."
            : MEMORY_MUTATION_TOOLS.has(toolName)
              ? "Webhook runs require approval before changing saved memory."
              : "Webhook runs require approval before modifying or executing commands on the bot's computer.",
      };
    }
    if (isMutatingBrowserTool(toolName)) {
      return {
        action: "ask",
        reason: "Webhook runs require approval before interacting with the bot's browser.",
      };
    }
    if (toolName.startsWith("mcp_")) {
      return {
        action: "ask",
        reason: "Guarded approval policy requires confirmation before invoking an external MCP tool.",
      };
    }
  }

  // Unattended background runs cannot silently poison standing memory without approval or an explicit allow rule.
  if (MEMORY_MUTATION_TOOLS.has(toolName) && unattended(context.scope)) {
    return {
      action: "ask",
      reason:
        context.scope === "webhook"
          ? "Webhook runs require approval before changing saved memory."
          : "Unattended runs require approval before changing saved memory.",
    };
  }

  return { action: "allow" };
}

/** Returns tool names that may require approval in this turn, for prompt guidance. */
export function potentialApprovalTools(
  toolNames: readonly string[],
  bot: Pick<Bot, "requireApprovalFor" | "approvalRules">,
  context: PolicyEvaluationContext,
): string[] {
  const out = new Set<string>();
  const rules = bot.approvalRules ?? [];
  for (const name of toolNames) {
    if (context.alwaysApproved.includes(name) || bot.requireApprovalFor.includes(name)) {
      out.add(name);
      continue;
    }
    if (context.multiParty && MEMORY_MUTATION_TOOLS.has(name)) {
      out.add(name);
      continue;
    }
    if (rules.some((r) => r.action !== "allow" && matchesScope(r.scope, context.scope) && matchToolPattern(r.tool, name))) {
      out.add(name);
      continue;
    }
    // An explicit allow rule lifts every default below for memory changes, as it does in `evaluateToolApproval`,
    // so the bot is not told to expect an approval that will never be asked for.
    if (MEMORY_MUTATION_TOOLS.has(name) && memoryAllowedByRule(name, rules, context.scope)) continue;
    if (context.profile === "strict" && (STRICT_TOOLS.has(name) || name.startsWith("mcp_") || isMutatingBrowserTool(name))) {
      out.add(name);
      continue;
    }
    if (context.profile === "guarded" && (GUARDED_TOOLS.has(name) || name.startsWith("mcp_") || isMutatingBrowserTool(name))) {
      out.add(name);
      continue;
    }
    if (MEMORY_MUTATION_TOOLS.has(name) && unattended(context.scope)) {
      out.add(name);
    }
  }
  return [...out];
}

// --- Cryptographic tool-call pinning ----------------------------------------

export interface ApprovalPinParams {
  source: ApprovalSource | null;
  generation: number;
  expiresAt: number | null;
  conversationId: string;
  messageId: string;
  botId: string;
  ownerId: string;
  toolCallId: string;
  approvalId: string;
  toolName: string;
  input: unknown;
  mcpBinding: string | null;
  libraryBinding: unknown;
}

const APPROVAL_PIN_PURPOSE = "approval-pin";
const LEGACY_HEX_PIN = /^[0-9a-f]{64}$/;

function approvalPinPayload(params: ApprovalPinParams): string {
  return canonicalJson({
    v: 1,
    source: params.source,
    generation: params.generation,
    expiresAt: params.expiresAt,
    conversationId: params.conversationId,
    messageId: params.messageId,
    botId: params.botId,
    ownerId: params.ownerId,
    toolCallId: params.toolCallId,
    approvalId: params.approvalId,
    toolName: params.toolName,
    input: params.input ?? null,
    mcpBinding: params.mcpBinding,
    libraryBinding: params.libraryBinding ?? null,
  });
}

const keyringOf = (secret: string | SecretKeyring): SecretKeyring =>
  typeof secret === "string" ? createSecrets(secret) : secret;

/** Computes a server-keyed domain-separated HMAC pin binding every security-relevant field of an approval request. */
export function computeApprovalPin(secret: string | SecretKeyring, params: ApprovalPinParams): string {
  return keyringOf(secret).sign(APPROVAL_PIN_PURPOSE, approvalPinPayload(params));
}

/** Short 16-char pin prefix safe to expose to the owner's client and verify on submit. */
export function approvalHashOf(pin: string): string {
  const parsed = parseSignature(pin);
  return (parsed ? parsed.mac : pin).slice(0, 16);
}

function safeHexEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isValidStoredPinFormat(storedPin: unknown): storedPin is string {
  return typeof storedPin === "string" && (parseSignature(storedPin) !== null || LEGACY_HEX_PIN.test(storedPin));
}

/** Verifies a full `botyardApprovalPin` in constant time (supports both rotated `k1.` and legacy hex pins). */
export function verifyApprovalPin(secret: string | SecretKeyring, params: ApprovalPinParams, storedPin: unknown): boolean {
  if (!isValidStoredPinFormat(storedPin)) return false;
  const payload = approvalPinPayload(params);
  return keyringOf(secret).verify(APPROVAL_PIN_PURPOSE, payload, storedPin, {
    legacyVerify: (rawKey) => safeHexEqual(createHmac("sha256", rawKey).update(payload).digest("hex"), storedPin),
  });
}

/** Verifies a client-submitted `approvalHash` against the full stored `botyardApprovalPin` in constant time. */
export function verifyApprovalHash(storedPin: unknown, candidateHash: string): boolean {
  if (!isValidStoredPinFormat(storedPin)) return false;
  return safeHexEqual(approvalHashOf(storedPin), candidateHash);
}

// --- Safe display summaries & notification labels ---------------------------

/** High-level summary for the in-app pending approvals inbox (no secrets or raw webhook bodies). */
export function summarizeToolCall(toolName: string, input: unknown): string {
  const rec = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  if (toolName === "computer_exec") return "Run a command on the bot's computer";
  if (toolName === "computer_write_file") {
    const p = typeof rec.path === "string" ? rec.path.slice(0, 120) : "";
    return p ? `Write file ${p}` : "Write a file on the bot's computer";
  }
  if (toolName === "computer_read_file") {
    const p = typeof rec.path === "string" ? rec.path.slice(0, 120) : "";
    return p ? `Read file ${p}` : "Read a file on the bot's computer";
  }
  if (toolName === "computer_update") return "Update the bot's computer image";
  if (toolName === "message_bot") return "Message another bot";
  if (toolName === "memory_write") {
    const scope = typeof rec.scope === "string" && ["user", "bot", "workspace"].includes(rec.scope) ? rec.scope : "saved";
    return typeof rec.id === "string" && rec.id ? `Update ${scope} memory` : `Save ${scope} memory`;
  }
  if (toolName === "memory_delete") {
    const scope = typeof rec.scope === "string" && ["user", "bot", "workspace"].includes(rec.scope) ? rec.scope : "saved";
    return `Delete ${scope} memory`;
  }
  if (toolName === "library_send") {
    const dest = typeof rec.destination === "string" ? rec.destination.slice(0, 80) : "a destination";
    return `Send a Library file to ${dest}`;
  }
  if (toolName === "create_skill") return "Publish a workspace skill";
  if (toolName === "create_routine") return "Create a routine";
  if (toolName === "register_mcp_server") return "Connect a tool server";
  if (toolName === "install_marketplace_item") return "Install a Marketplace item";
  if (toolName === "browser_open") return "Open a page in the browser";
  if (toolName === "browser_click") return "Click in the browser";
  if (toolName === "browser_type") return "Type text in the browser";
  if (toolName === "browser_key") return "Press keys in the browser";
  if (toolName === "browser_scroll") return "Scroll in the browser";
  if (toolName === "browser_back") return "Go back in the browser";
  if (toolName === "browser_tabs") return "Switch browser tabs";
  if (toolName.startsWith("browser_")) return "Use the browser";
  if (toolName.startsWith("mcp_")) {
    const sep = toolName.indexOf("__");
    if (sep > 4) {
      const server = toolName.slice(4, sep);
      const tool = toolName.slice(sep + 2);
      return `Use ${tool} from ${server}`;
    }
  }
  return `Use ${toolName}`.slice(0, 240);
}

/**
 * Minimal plain-text action verb for outbound notifications (email/push/Slack/Discord/ntfy).
 * Intentionally carries ZERO tool arguments, file paths, or webhook payload text.
 */
export function safeNotificationActionLabel(
  kind: PendingActionKind,
  calls: readonly PendingApprovalCall[],
  takeover?: HumanTakeoverRequest,
): string {
  if (kind === "human_takeover") {
    return takeover?.reason ? "needs your help in its browser" : "is waiting for you to take over";
  }
  if (calls.length > 1) return `needs approval for ${calls.length} actions`;
  const tool = calls[0]?.toolName;
  if (!tool) return "needs your approval";
  if (tool === "computer_exec") return "wants to run a command";
  if (tool === "computer_write_file") return "wants to write a file";
  if (tool === "computer_read_file") return "wants to read a file";
  if (tool === "message_bot") return "wants to message another bot";
  if (tool === "memory_write") return "wants to save a memory";
  if (tool === "memory_delete") return "wants to delete a memory";
  if (tool === "library_send") return "wants to send a Library file";
  if (tool.startsWith("browser_")) return "wants to use its browser";
  if (tool.startsWith("mcp_")) return "wants to use an external tool";
  return "needs your approval";
}
