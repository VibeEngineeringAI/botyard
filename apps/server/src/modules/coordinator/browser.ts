/**
 * Provider-agnostic Chromium CDP browser driver over a raw NUL-delimited CdpPipe.
 *
 * Architecture & security boundaries:
 * - One Chromium process per computer, launched with `--remote-debugging-pipe` (no guest TCP port).
 * - One ephemeral `BrowserContext` per conversation by default (`profile: "conversation"`),
 *   so cookies/storage never leak across chats. `profile: "bot"` uses the persistent profile dir.
 * - AXTree-first observation (`Accessibility.getFullAXTree`, ~100 ms) with `[eN]` element refs;
 *   screenshots are captured on demand as JPEG (q=60, 1280x800, DPR=1).
 * - Full driver/runner-side control fencing: validates `{ epoch, actor, controllerSession, targetId }`,
 *   drains already-dispatched bot input before acknowledging human takeover, binds consent to
 *   authoritative browser-reported origin/target (navigation invalidates consent), and redacts
 *   password/OTP/payment fields on handback.
 *
 * Shell-isolation scope boundary (Phase 1):
 * - Same-UID guest shell isolation (preventing `computer_exec` from inspecting Chromium memory/profile)
 *   is explicitly out of scope for Phase 1 and delegated to the host/guest Shirudo isolation boundary.
 *   `BrowserIsolationHook` below marks the exact integration point where Shirudo hooks in.
 */
import type {
  BrowserAction,
  BrowserFence,
  BrowserInputEvent,
  BrowserObservation,
  BrowserProfileScope,
  BrowserTab,
  ScreenFrame,
  ScreenMode,
} from "@botyard/core";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import type { CdpPipe, GuestBrowser } from "./provider.ts";
import { scrubSecrets } from "./unkernel.ts";

export const BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_CDP_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_AX_TEXT_CHARS = 6_000;
const MAX_UNACKED_SCREENCAST = 2;
const CDP_CALL_TIMEOUT_MS = 30_000;
/** Tighter CDP timeout for interactive human pointer/key/text events so a busy renderer never stalls the input queue for 30s. */
const HUMAN_INPUT_TIMEOUT_MS = 5_000;
const DRAIN_TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 10_000;
/** Matches the 512 MiB default bot: the least a headless Chromium loads pages with (see ComputerSpec.memoryMiB). */
export const MIN_BROWSER_MEMORY_MIB = 512;
const MAX_TABS_PER_CONVERSATION = 16;
/** Conversations kept with live browser state; the least recently used idle one is disposed beyond this. */
const MAX_CONVERSATIONS = 32;
/** Evicted conversations' fencing epochs remembered so a returning conversation never restarts at epoch 0. */
const MAX_EVICTED_EPOCHS = 1024;
/** After a handback, bot screenshots of the same page keep sensitive fields masked for this long... */
const POST_HANDBACK_MASK_MS = 120_000;
/** ...or for this many screenshots, whichever ends first (or until the tab leaves the handback origin). */
const POST_HANDBACK_MASK_SHOTS = 5;
/** More mask rectangles than this means the page cannot be redacted reliably: the screenshot is omitted. */
const MAX_REDACT_RECTS = 512;
const MAX_AX_MASK_NODES = 64;
const REDACT_PAD_PX = 3;
const DISPOSE_TIMEOUT_MS = 2_000;
const FIRST_FRAME_FALLBACK_MS = 300;
/** Screencast capture resolution (viewport CSS remains 1280x800; scaled JPEG cuts guest encode work ~2x). */
const SCREENCAST_MAX_WIDTH = 960;
const SCREENCAST_MAX_HEIGHT = 600;
const SCREENCAST_QUALITY = 50;
/** Minimum interval between screencast frame ACKs while the main frame is loading (~10 fps). */
const SCREENCAST_LOADING_ACK_MS = 100;
/** ...while a person controls the page (~20 fps keeps typing and pointer feedback responsive)... */
const SCREENCAST_INTERACTIVE_ACK_MS = 50;
/** ...and while viewers only watch (~8 fps): Chromium encodes the next JPEG only after an ACK, in software. */
const SCREENCAST_PASSIVE_ACK_MS = 125;
/** Maximum extra wait for DOMContentLoaded after bot `open` so observations rarely see a blank page. */
const BOT_OPEN_DCL_WAIT_MS = 2_500;
/** Concurrent DOM.getBoxModel calls when locating accessibility-tree fields to mask. */
const AX_RECT_CONCURRENCY = 8;
/** `browser_wait` text polling: page innerText at these intervals (the last repeats)... */
const WAIT_TEXT_POLL_MS = [250, 500] as const;
/** ...with an accessibility-tree check at least this often, so text only in aria labels or frames still matches. */
const WAIT_TEXT_AX_FALLBACK_MS = 1_500;
/** An observe with a screenshot this soon after a text-only capture of the unchanged page reuses its AX tree. */
const OBSERVATION_REUSE_MS = 1_000;
/** Returned by a guarded in-page script whose isolated world is not the one the driver created. */
export const GUARD_STALE = "botyard-guard-stale";

/** Explicit hook point where Shirudo shell/browser isolation plugs in (out of scope for Phase 1). */
export interface BrowserIsolationHook {
  /** Called before opening Chromium to resolve an isolated profile path or wrapper policy. */
  prepareLaunch?(context: { computerId?: string; profile: BrowserProfileScope; userDataDir: string }): Promise<{ userDataDir: string }> | { userDataDir: string };
}

export class BrowserDriverError extends Error {
  readonly code:
    | "stale_fence"
    | "lifecycle_fenced"
    | "consent_invalidated"
    | "control_conflict"
    | "private_takeover"
    | "sensitive_field"
    | "stale_ref"
    | "invalid_url"
    | "insufficient_memory"
    | "input_timeout"
    | "not_running"
    | "protocol";
  constructor(code: BrowserDriverError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BrowserDriverError";
    this.code = code;
  }
}

interface ScreencastSubscriber {
  send: (frame: ScreenFrame) => void;
  close: () => void;
  controllerSession?: string;
  userId?: string;
}

interface CdpResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface TargetTabState {
  targetId: string;
  sessionId: string;
  mainFrameId?: string;
  url: string;
  origin: string;
  title: string;
  loading?: boolean;
}

interface PendingNavigationWaiter {
  tabSessionId: string;
  /** Set once CDP reports `Page.frameStartedLoading` for the main frame so stale `frameStoppedLoading` from a prior load cannot unlock early. */
  started: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface FrameTreeNode {
  frame?: { id?: string; parentId?: string; url?: string; urlFragment?: string };
  childFrames?: FrameTreeNode[];
}

/** How a capture is redacted: `handback` also suppresses every field value and scrubs codes from text. */
type RedactionMode = "handback" | "fields";

interface ReusableCapture {
  at: number;
  refsEpoch: number;
  targetId: string;
  url: string;
  mode: RedactionMode | undefined;
  text: string;
  maskNodeIds: number[];
}

/** An isolated world the driver created, and the random token it planted there to recognise it later. */
interface GuardWorld {
  contextId: number;
  token: string;
}

interface ConversationBrowserState {
  conversationId: string;
  profile: BrowserProfileScope;
  browserContextId?: string;
  tabs: TargetTabState[];
  activeTabIndex: number;
  refsEpoch: number;
  refs: Map<string, number>;
  /** Element refs identified as password/OTP/card inputs in the latest AXTree. */
  sensitiveRefs: Set<string>;
  /** Monotonic fencing epoch for bot vs human arbitration. */
  epoch: number;
  mode: ScreenMode;
  /** Set while a `take` is draining in-flight bot ops & verifying origin (blocks both bot & human input until committed). */
  claiming?: { controllerSession: string; userId?: string; epoch: number };
  controllerSession?: string;
  controllerUserId?: string;
  /** Authoritative origin & target bound when human takeover was granted; cross-origin navigation pauses input until re-consented. */
  consentOrigin?: string;
  consentTargetId?: string;
  consentPendingOrigin?: string;
  /** In-flight bot actions/observations; drained before acknowledging human takeover. */
  inflightBotOps: Set<Promise<unknown>>;
  /** In-flight human input batches; drained before releasing held keys and capturing redacted handback. */
  inflightHumanInputs: Set<Promise<unknown>>;
  /** Wakes an active `browser_wait` immediately when human takeover starts. */
  waitAbort?: AbortController;
  /** Serialises mutations on this conversation's page. */
  opChain: Promise<void>;
  /** Serialises concurrent human input batches so out-of-order HTTP arrivals cannot scramble clicks or typing. */
  humanInputChain: Promise<void>;
  /** Set while a human-triggered navigation (`nav`) is awaiting its main-frame commit/stop event. */
  pendingNav?: PendingNavigationWaiter;
  /** Tracks rapid multi-clicks (double/triple click) during human control. */
  lastClick?: { b: 0 | 1 | 2; x: number; y: number; at: number; count: number };
  /** Currently pressed mouse buttons / keyboard codes during human control (released on handback). */
  heldButtons: Set<0 | 1 | 2>;
  heldKeys: Set<string>;
  /** Active screencast subscribers for this conversation. */
  screencastListeners: Set<ScreencastSubscriber>;
  screencastRunning: boolean;
  screencastSeq: number;
  /** Frames Chromium sent whose ACK has not completed yet. */
  unackedFrames: number;
  lastScreencastAckAt: number;
  /** Frame ACKs waiting for the pacing interval, oldest first. */
  screencastAckQueue: Array<{ tabSessionId: string; frameSessionId: number }>;
  screencastAckTimer?: ReturnType<typeof setTimeout>;
  /** The latest text-only capture, which an observe with a screenshot right after it may reuse. */
  lastCapture?: ReusableCapture;
  /** Optional waiter resolved when the main frame fires DOMContentLoaded or load (bot `open`). */
  pendingDcl?: { tabSessionId: string; resolve: () => void };
  /** Bot screenshots keep sensitive fields masked for a short while after a person hands control back. */
  postHandbackMask?: { until: number; targetId: string; origin: string; shotsLeft: number };
}

/** Extracts an authoritative origin string from a URL (never trusts bot-supplied labels). */
export function authoritativeOriginOf(url: string | undefined): string {
  if (!url) return "null";
  if (url === "about:blank") return "about:blank";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    if (parsed.protocol === "data:") return "data:";
    return "null";
  } catch {
    return "null";
  }
}

/** Validates a URL that a bot is allowed to open in the browser. */
export function validateBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new BrowserDriverError("invalid_url", "URL must not be empty.");
  if (trimmed === "about:blank") return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Allow bare hostnames like "example.com" by defaulting to https://
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed)) {
      parsed = new URL(`https://${trimmed}`);
    } else {
      throw new BrowserDriverError("invalid_url", "Provide a valid http:// or https:// URL.");
    }
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new BrowserDriverError("invalid_url", `Opening ${protocol} URLs is not allowed.`);
  }
  return parsed.href;
}

/**
 * Field labels/names/ids/placeholders that mark a password, one-time code, recovery code or payment input.
 * Matched against camelCase/snake_case-normalized metadata (see `normalizeFieldMeta`). Shared with the
 * in-page detection scripts below so both sides agree.
 */
export const SENSITIVE_FIELD_RE = /\b(pass(word|code|phrase|wd)|pwd|otp|totp|one[- ]?time|2fa|mfa|two[- ]?(factor|step)|2[- ]?step|verification|verify\s*code|auth(entication)?\s*code|authenticator|sms\s*code|text\s*code|email\s*code|login\s*code|sign[- ]?in\s*code|access\s*code|confirmation\s*code|recovery\s*(code|key|phrase)|backup\s*code|security\s*(code|key|question|answer)|[4-8][- ]?digit|(four|five|six|seven|eight)[- ]?digit|pin|cvv2?|cvc2?|csc|card\s*(number|num|no|code|verification)|credit\s*card|debit\s*card|cc\s*(num|number|cvc|cvv|csc|exp)|expir(y|ation)|exp\s*date|iban|routing\s*number|account\s*number|ssn|social\s*security|secret|private\s*key|seed\s*phrase|mnemonic|api\s*key|token)\b/i;

function normalizeFieldMeta(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function luhnPasses(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/**
 * Scrubs secrets, Luhn-valid payment card numbers, OTP-like digit runs and alphanumeric recovery/backup codes
 * from redacted handback text and titles.
 */
export function scrubRedactedText(text: string): string {
  let out = scrubSecrets(text);
  // Mask 13-19 digit sequences that pass Luhn (credit/debit cards).
  out = out.replace(/(?:\d[ -]?){13,19}/g, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhnPasses(digits) ? "[REDACTED_CARD]" : match;
  });
  // Grouped recovery/backup codes such as `A1B2-C3D4-E5F6` or `abcde-12345` (at least one digit somewhere).
  out = out.replace(/(?<![A-Za-z0-9_])(?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{4,6}(?:-[A-Za-z0-9]{4,6}){1,7}(?![A-Za-z0-9_])/g, "[REDACTED_CODE]");
  // Ungrouped mixed letter+digit codes of 8-24 characters (backup codes, TOTP seeds, one-time tokens).
  out = out.replace(/(?<![A-Za-z0-9_/.:-])(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{8,24}(?![A-Za-z0-9_/.:-])/g, "[REDACTED_CODE]");
  // Mask standalone 4-8 digit numeric runs (OTP / verification / PIN codes) on redacted handback.
  out = out.replace(/(?<![A-Za-z0-9_/.:-])\d{4,8}(?![A-Za-z0-9_/.:-])/g, "[REDACTED_CODE]");
  return out;
}

/** Strips query strings and fragments (OAuth codes, magic-link tokens) from a page URL. */
export function sanitizePageUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw === "about:blank") return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.origin !== "null" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio",
  "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
  "slider", "spinbutton", "listbox", "treeitem",
]);

/** Roles a person can type into; a focused one is always masked in redacted screenshots. */
const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

const STRUCTURAL_ROLES = new Set([
  "heading", "img", "status", "alert", "dialog", "banner", "main", "navigation",
  "form", "table", "row", "cell", "columnheader", "StaticText",
]);

interface RawAxNode {
  nodeId?: string;
  parentId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  description?: { value?: string };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

function axNodeFacts(node: RawAxNode): {
  role: string;
  name: string;
  props: Map<string, unknown>;
  isProtected: boolean;
  isSensitive: boolean;
  focusedEditable: boolean;
} {
  const role = String(node.role?.value ?? "").trim();
  const props = new Map<string, unknown>();
  for (const prop of node.properties ?? []) {
    if (prop.name) props.set(prop.name, prop.value?.value);
  }
  const name = String(node.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  const autocomplete = String(props.get("autocomplete") ?? "");
  const isProtected = props.get("protected") === true
    || props.get("invalid") === "password"
    || /password|one-time-code|^cc-/i.test(autocomplete);
  const interactive = INTERACTIVE_ROLES.has(role);
  const description = String(node.description?.value ?? "");
  const isSensitive = isProtected
    || (interactive && SENSITIVE_FIELD_RE.test(normalizeFieldMeta(`${name} ${description}`)));
  const focusedEditable = EDITABLE_ROLES.has(role) && props.get("focused") === true;
  return { role, name, props, isProtected, isSensitive, focusedEditable };
}

/**
 * Inspects the accessibility tree's focused node. The AX tree pierces closed shadow roots, which page-world
 * and isolated-world scripts cannot see into, so this is the second guard against typing into secrets.
 */
export function axFocusedIsSensitive(nodes: RawAxNode[]): boolean {
  for (const node of nodes) {
    if (node.ignored) continue;
    const facts = axNodeFacts(node);
    if (facts.props.get("focused") !== true) continue;
    if (facts.isSensitive) return true;
  }
  return false;
}

/**
 * Formats Chromium's `Accessibility.getFullAXTree` response into a concise,
 * prompt-safe text representation with `[eN]` refs for interactive elements.
 * Protected/password/OTP/card field values are strictly omitted; when `redactValues`
 * is true (handback captures), ALL field values are suppressed.
 * `maskNodeIds` lists DOM nodes to cover in redacted screenshots: sensitive fields and the focused editable.
 */
export function formatAxTree(
  nodes: RawAxNode[],
  maxChars = MAX_AX_TEXT_CHARS,
  options: { redactValues?: boolean } = {},
): { text: string; refs: Map<string, number>; sensitiveRefs: Set<string>; maskNodeIds: number[] } {
  const refs = new Map<string, number>();
  const sensitiveRefs = new Set<string>();
  const maskNodeIds: number[] = [];
  const lines: string[] = [];
  let refCounter = 0;
  let totalChars = 0;
  let truncated = false;
  const byId = new Map<string, RawAxNode>();
  for (const node of nodes) if (node.nodeId) byId.set(node.nodeId, node);
  // A field's value is repeated as StaticText inside it; the field line already shows (or deliberately hides) it.
  const insideField = (node: RawAxNode): boolean => {
    let parentId = node.parentId;
    for (let depth = 0; depth < 12 && parentId; depth++) {
      const parent = byId.get(parentId);
      if (!parent) return false;
      const role = String(parent.role?.value ?? "");
      if (EDITABLE_ROLES.has(role) || parent.properties?.some((p) => p.name === "editable" && p.value?.value)) return true;
      parentId = parent.parentId;
    }
    return false;
  };

  for (const node of nodes) {
    if (node.ignored) continue;
    const { role, name, props, isProtected, isSensitive, focusedEditable } = axNodeFacts(node);
    if (!role) continue;
    if ((isSensitive || focusedEditable) && typeof node.backendDOMNodeId === "number") {
      maskNodeIds.push(node.backendDOMNodeId);
    }
    if (truncated) continue;
    if (role === "StaticText" && insideField(node)) continue;
    const interactive = INTERACTIVE_ROLES.has(role);
    const structural = STRUCTURAL_ROLES.has(role);
    if (!interactive && !structural) continue;

    // Never include the value of protected/sensitive nodes, and suppress ALL field values on redacted handback!
    const rawVal = (isSensitive || options.redactValues)
      ? ""
      : String(node.value?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 160);

    if (!interactive && !name && !rawVal) continue;

    let prefix = "";
    if (interactive && typeof node.backendDOMNodeId === "number") {
      const ref = `e${++refCounter}`;
      refs.set(ref, node.backendDOMNodeId);
      if (isSensitive) sensitiveRefs.add(ref);
      prefix = `[${ref}] `;
    }

    const attrs: string[] = [];
    if (props.get("focused") === true) attrs.push("focused");
    if (props.get("disabled") === true) attrs.push("disabled");
    if (props.get("checked") === "true" || props.get("checked") === true) attrs.push("checked");
    if (props.get("selected") === true) attrs.push("selected");
    if (props.get("expanded") === true) attrs.push("expanded");
    if (isProtected) attrs.push("protected");

    let line = `${prefix}${role}`;
    if (name) line += ` ${JSON.stringify(name)}`;
    if (rawVal && rawVal !== name) line += ` value=${JSON.stringify(rawVal)}`;
    if (attrs.length) line += ` (${attrs.join(", ")})`;

    if (totalChars + line.length + 1 > maxChars) {
      lines.push("…[accessibility tree truncated]");
      truncated = true;
      continue;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  return { text: lines.join("\n"), refs, sensitiveRefs, maskNodeIds };
}

/**
 * Field-classification helpers shared by the in-page scripts. They only ever run in an isolated world
 * (`Page.createIsolatedWorld`), where page scripts cannot shadow globals, prototypes or `document.activeElement`.
 */
const FIELD_HELPERS_JS = `
  const hintRe = new RegExp(${JSON.stringify(SENSITIVE_FIELD_RE.source)}, 'i');
  const sel = 'input[type="password"], input[autocomplete~="one-time-code"], input[autocomplete^="cc-"], input[autocomplete*="password"]';
  const norm = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\\s+/g, ' ');
  const NON_TEXT_INPUTS = new Set(['hidden', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color', 'file']);
  const isEditable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'INPUT') return !NON_TEXT_INPUTS.has(String(el.type || 'text').toLowerCase());
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || role === 'combobox') return true;
    return el.isContentEditable === true;
  };
  // Every selector in sel names an input element: the cheap name test skips selector matching for everything else.
  const mayMatchSel = (el) => {
    const ln = el.localName;
    return ln === 'input' || (typeof ln === 'string' && ln.length === 5 && ln.toLowerCase() === 'input');
  };
  const idText = (el, attr) => {
    const ids = (el.getAttribute(attr) || '').split(/\\s+/).filter(Boolean);
    if (!ids.length) return '';
    const root = el.getRootNode();
    return ids.map((id) => {
      const n = root && root.getElementById ? root.getElementById(id) : null;
      return n ? (n.textContent || '') : '';
    }).join(' ');
  };
  const isSensitive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (mayMatchSel(el) && el.matches && el.matches(sel)) return true;
    if (!isEditable(el)) return false;
    const labelText = el.labels ? Array.from(el.labels).map((l) => l.textContent || '').join(' ') : '';
    const meta = norm([
      el.getAttribute('name'), el.id, el.getAttribute('aria-label'), idText(el, 'aria-labelledby'),
      idText(el, 'aria-describedby'), el.getAttribute('placeholder'), el.getAttribute('autocomplete'),
      el.getAttribute('title'), labelText,
    ].filter(Boolean).join(' '));
    if (hintRe.test(meta)) return true;
    // Split one-time-code boxes: short numeric inputs (one digit per box, or a short PIN).
    if (el.tagName === 'INPUT') {
      const max = el.maxLength;
      const numeric = el.inputMode === 'numeric' || el.type === 'tel' || el.type === 'number' || /\\\\d|0-9/.test(el.pattern || '');
      if (max >= 1 && max <= 8 && numeric) return true;
    }
    return false;
  };
`;

/**
 * Collects viewport rectangles (CSS px of the top frame) to paint over in a redacted screenshot: sensitive
 * fields across the document, open shadow roots and same-origin frames, the focused editable element, and
 * every frame or plugin whose document cannot be inspected (cross-origin iframes such as Stripe or an IdP
 * are covered whole). Nothing in the page is modified; the server composites the masks onto the JPEG.
 */
export const REDACTION_COLLECT_SCRIPT = `(() => {
  ${FIELD_HELPERS_JS}
  const rects = [];
  const push = (r, ox, oy) => {
    if (r && r.width > 0 && r.height > 0) rects.push([r.left + ox, r.top + oy, r.width, r.height]);
  };
  const frameOffset = (frameEl) => {
    const r = frameEl.getBoundingClientRect();
    const view = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
    const cs = view ? view.getComputedStyle(frameEl) : null;
    const padL = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
    const padT = cs ? parseFloat(cs.paddingTop) || 0 : 0;
    return [r.left + frameEl.clientLeft + padL, r.top + frameEl.clientTop + padT];
  };
  let elements = 0;
  const visit = (root, ox, oy, depth) => {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll('*')) {
      if (++elements > 200000) throw new Error('Document too large to redact.');
      if (el.shadowRoot) visit(el.shadowRoot, ox, oy, depth);
      const tag = el.tagName;
      if (tag === 'IFRAME' || tag === 'FRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch { inner = null; }
        if (inner && depth < 8) {
          const [fx, fy] = frameOffset(el);
          visit(inner, ox + fx, oy + fy, depth + 1);
        } else {
          push(el.getBoundingClientRect(), ox, oy);
        }
        continue;
      }
      if (tag === 'OBJECT' || tag === 'EMBED' || tag === 'PORTAL' || tag === 'FENCEDFRAME') {
        push(el.getBoundingClientRect(), ox, oy);
        continue;
      }
      if (isSensitive(el)) push(el.getBoundingClientRect(), ox, oy);
    }
  };
  visit(document, 0, 0, 0);
  // Defense in depth: the focused editable element is always covered, sensitive-looking or not.
  let active = document.activeElement;
  let ox = 0;
  let oy = 0;
  for (let depth = 0; depth < 16 && active; depth++) {
    if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue; }
    if (active.tagName === 'IFRAME' || active.tagName === 'FRAME') {
      let inner = null;
      try { inner = active.contentDocument; } catch { inner = null; }
      if (!inner || !inner.activeElement) break;
      const [fx, fy] = frameOffset(active);
      ox += fx;
      oy += fy;
      active = inner.activeElement;
      continue;
    }
    break;
  }
  if (active && isEditable(active)) push(active.getBoundingClientRect(), ox, oy);
  return { w: window.innerWidth, h: window.innerHeight, rects };
})()`;

/**
 * Checks whether the currently focused element (descending into open Shadow DOM and same-origin iframes)
 * is a password/OTP/card input. Cross-origin iframes fail closed (return true) so bots cannot type into
 * payment/auth iframes such as Stripe or Adyen. Always evaluated in an isolated world.
 */
export const SENSITIVE_ACTIVE_ELEMENT_SCRIPT = `(() => {
  ${FIELD_HELPERS_JS}
  let el = document.activeElement;
  for (let depth = 0; depth < 16 && el; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let inner = null;
      try { inner = el.contentDocument; } catch { return true; }
      if (!inner || !inner.activeElement) return true;
      el = inner.activeElement;
      continue;
    }
    break;
  }
  return isSensitive(el);
})()`;

/**
 * Wraps an in-page script for an isolated world the driver keeps: `install` plants the world's random token
 * (only ever right after the world was created), otherwise the token is verified before the script runs and a
 * mismatch answers GUARD_STALE. The comparison is strict and comes first, so a world that never received the
 * token (say, a page's main world that inherited a reused context id) cannot produce the script's answer.
 */
export function guardedScript(token: string, install: boolean, script: string): string {
  return `(() => { 'use strict'; const token = ${JSON.stringify(token)}; const install = ${install};
  if (install) globalThis.__botyardGuard = token;
  else if (globalThis.__botyardGuard !== token) return ${JSON.stringify(GUARD_STALE)};
  return (${script});
})()`;
}

/** Whether the page's rendered text contains `needle` (already lower-cased); evaluated in a guard world. */
export function pageTextIncludesScript(needle: string): string {
  return `(() => { const body = document.body; return body ? String(body.innerText || '').toLowerCase().includes(${JSON.stringify(needle)}) : false; })()`;
}

const KEY_DEFS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Esc: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

const MAX_WHEEL_DELTA = 2400;
const MULTI_CLICK_MS = 400;
const MULTI_CLICK_PX = 12;
const DEFAULT_NAV_COMMIT_TIMEOUT_MS = 5_000;

function buttonsBitmask(heldButtons: ReadonlySet<0 | 1 | 2>): number {
  return (heldButtons.has(0) ? 1 : 0) | (heldButtons.has(2) ? 2 : 0) | (heldButtons.has(1) ? 4 : 0);
}

function clampWheelDelta(delta: number): number {
  if (!Number.isFinite(delta)) return 0;
  return Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, delta));
}

function resolveHumanKeyEvent(ev: Extract<BrowserInputEvent, { t: "key" }>): {
  type: "keyDown" | "rawKeyDown" | "keyUp";
  code: string;
  key: string;
  modifiers: number;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  text?: string;
  unmodifiedText?: string;
} {
  const mods = ev.mods ?? 0;
  const known = KEY_DEFS[ev.key] ?? KEY_DEFS[ev.code];
  let keyCode = known?.keyCode ?? 0;
  if (keyCode === 0) {
    if (/^Key[A-Z]$/.test(ev.code)) keyCode = ev.code.charCodeAt(3);
    else if (/^Digit[0-9]$/.test(ev.code)) keyCode = ev.code.charCodeAt(5);
    else if (ev.key.length === 1) keyCode = ev.key.toUpperCase().charCodeAt(0);
  }
  const noCmdMods = (mods & (1 | 2 | 4)) === 0;
  const text = ev.down && noCmdMods
    ? (known?.text ?? (ev.key.length === 1 ? ev.key : undefined))
    : undefined;
  return {
    type: ev.down ? (text !== undefined ? "keyDown" : "rawKeyDown") : "keyUp",
    code: ev.code,
    key: known?.key ?? ev.key,
    modifiers: mods,
    ...(keyCode > 0 ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}),
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  };
}

function parseKeyChord(chord: string): { key: string; code: string; keyCode: number; text?: string; modifiers: number } {
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let main = parts.at(-1) ?? chord;
  for (const mod of parts.slice(0, -1)) {
    const lower = mod.toLowerCase();
    if (lower === "alt") modifiers |= 1;
    else if (lower === "control" || lower === "ctrl") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "command") modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }
  const known = KEY_DEFS[main];
  if (known) return { ...known, modifiers };
  if (main.length === 1) {
    const upper = main.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(main) ? `Digit${main}` : main;
    return {
      key: main,
      code,
      keyCode: upper.charCodeAt(0),
      ...(modifiers === 0 || modifiers === 8 ? { text: main } : {}),
      modifiers,
    };
  }
  return { key: main, code: main, keyCode: 0, modifiers };
}

interface RedactionRects {
  /** Top-frame viewport size in CSS px the rectangles are relative to. */
  w: number;
  h: number;
  rects: number[][];
}

function parseRedactionRects(value: unknown): RedactionRects {
  const v = value as { w?: unknown; h?: unknown; rects?: unknown } | null;
  const ok = v !== null && typeof v === "object"
    && typeof v.w === "number" && Number.isFinite(v.w) && v.w > 0
    && typeof v.h === "number" && Number.isFinite(v.h) && v.h > 0
    && Array.isArray(v.rects) && v.rects.length <= MAX_REDACT_RECTS
    && v.rects.every((r) => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === "number" && Number.isFinite(n)));
  if (!ok) throw new BrowserDriverError("protocol", "The page's redaction scan returned an unusable result.");
  return v as RedactionRects;
}

function frameSignature(tree: FrameTreeNode): string {
  const parts: string[] = [];
  const walk = (node: FrameTreeNode) => {
    parts.push(`${node.frame?.id ?? "?"}=${node.frame?.url ?? ""}`);
    for (const child of node.childFrames ?? []) walk(child);
  };
  walk(tree);
  return parts.sort().join("\n");
}

/** A pixel box `[left, top, right, bottom)` of a screenshot. */
export type PixelBox = [number, number, number, number];

/**
 * Reduces mask boxes to an equivalent smaller set: exact duplicates and boxes inside another box are dropped,
 * and two boxes whose union is itself a box are merged. Exactly the same pixels stay covered.
 */
export function mergePixelBoxes(input: readonly PixelBox[]): PixelBox[] {
  const unique = new Map<string, PixelBox>();
  for (const box of input) {
    if (box[2] > box[0] && box[3] > box[1]) unique.set(box.join(","), box);
  }
  const boxes = [...unique.values()];
  const contains = (a: PixelBox, b: PixelBox) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length;) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        let next: PixelBox | undefined;
        if (contains(a, b)) next = a;
        else if (contains(b, a)) next = b;
        else if ((a[0] === b[0] && a[2] === b[2] && a[1] <= b[3] && b[1] <= a[3])
          || (a[1] === b[1] && a[3] === b[3] && a[0] <= b[2] && b[0] <= a[2])) {
          next = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
        }
        if (!next) {
          j++;
          continue;
        }
        boxes[i] = next;
        boxes.splice(j, 1);
        changed = true;
        // The box grew: boxes already passed over may now merge with it.
        j = i + 1;
      }
    }
  }
  return boxes;
}

/** Paints opaque boxes over the given viewport rectangles of a JPEG screenshot. */
export async function compositeRedactions(jpeg: Buffer, lists: RedactionRects[]): Promise<Buffer> {
  const meta = await sharp(jpeg, { failOn: "error" }).metadata();
  const width = meta.width;
  const height = meta.height;
  if (!width || !height) throw new BrowserDriverError("protocol", "The screenshot could not be decoded for redaction.");
  const boxes: PixelBox[] = [];
  for (const list of lists) {
    const sx = width / list.w;
    const sy = height / list.h;
    for (const [x, y, w, h] of list.rects as Array<[number, number, number, number]>) {
      const left = Math.max(0, Math.floor(x * sx) - REDACT_PAD_PX);
      const top = Math.max(0, Math.floor(y * sy) - REDACT_PAD_PX);
      const right = Math.min(width, Math.ceil((x + w) * sx) + REDACT_PAD_PX);
      const bottom = Math.min(height, Math.ceil((y + h) * sy) + REDACT_PAD_PX);
      if (right <= left || bottom <= top) continue;
      boxes.push([left, top, right, bottom]);
    }
  }
  const overlays = mergePixelBoxes(boxes).map(([left, top, right, bottom]) => ({
    input: { create: { width: right - left, height: bottom - top, channels: 3 as const, background: "#111111" } },
    left,
    top,
  }));
  if (overlays.length === 0) return jpeg;
  return sharp(jpeg, { failOn: "error" }).composite(overlays).jpeg({ quality: 60 }).toBuffer();
}

function subscriberMatches(sub: ScreencastSubscriber, controllerSession: string | undefined, userId: string | undefined): boolean {
  return Boolean(controllerSession)
    && sub.controllerSession === controllerSession
    && (!userId || sub.userId === userId);
}

export interface BrowserDriverOptions {
  openPipe: (userDataDir: string, signal?: AbortSignal) => Promise<CdpPipe>;
  memoryMiB?: number;
  computerId?: string;
  profileDir?: string;
  isolationHook?: BrowserIsolationHook;
  now?: () => number;
  /** Maximum wait for a human-triggered back/forward/reload main-frame commit before failing closed. */
  navCommitTimeoutMs?: number;
  /**
   * How long a new screencast subscriber waits for Chromium's first screencast frame before the driver
   * captures one itself. Chromium sends no screencast frames for a page that never repaints (about:blank).
   */
  firstFrameFallbackMs?: number;
  /** Minimum intervals between screencast frame ACKs (see the SCREENCAST_*_ACK_MS defaults). */
  screencastAckMs?: { interactive?: number; passive?: number; loading?: number };
  /** Maximum wait for disposing conversation tabs/contexts during close or suspend (default DISPOSE_TIMEOUT_MS). */
  disposeTimeoutMs?: number;
  /** Maximum wait for interactive human pointer/key/text CDP dispatch (default HUMAN_INPUT_TIMEOUT_MS). */
  humanInputTimeoutMs?: number;
}

export class BrowserDriver implements GuestBrowser {
  private readonly openPipe: BrowserDriverOptions["openPipe"];
  private readonly memoryMiB: number | undefined;
  private readonly computerId: string | undefined;
  private readonly profileDir: string;
  private readonly isolationHook: BrowserIsolationHook | undefined;
  private readonly now: () => number;
  private readonly navCommitTimeoutMs: number;
  private readonly firstFrameFallbackMs: number;
  private readonly screencastAckMs: { interactive: number; passive: number; loading: number };
  private readonly disposeTimeoutMs: number;
  private readonly humanInputTimeoutMs: number;

  private pipe?: CdpPipe;
  /** Profile scope the running Chromium was launched for (its user data dir). */
  private pipeProfile?: BrowserProfileScope;
  private opening?: { profile: BrowserProfileScope; promise: Promise<CdpPipe> };
  private unsubData?: () => void;
  private unsubClose?: () => void;
  private rxChunks: Buffer[] = [];
  private rxBytes = 0;
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly conversations = new Map<string, ConversationBrowserState>();
  private readonly sessionToConv = new Map<string, ConversationBrowserState>();
  private readonly evictedEpochs = new Map<string, number>();
  /** Isolated worlds kept for the sensitive-field checks, per tab session and frame id. */
  private readonly guardWorlds = new Map<string, Map<string, GuardWorld>>();
  /** Worlds being created, per tab session: an invalidation of their frame meanwhile marks them `changed`. */
  private readonly guardCreations = new Map<string, Set<{ frameId: string; changed: boolean }>>();
  private snapshotFenceCount = 0;
  private prewarming?: Promise<void>;
  private disconnected = false;
  private closed = false;

  constructor(options: BrowserDriverOptions) {
    this.openPipe = options.openPipe;
    this.memoryMiB = options.memoryMiB;
    this.computerId = options.computerId;
    this.profileDir = options.profileDir ?? "/tmp/botyard-chromium";
    this.isolationHook = options.isolationHook;
    this.now = options.now ?? (() => Date.now());
    this.navCommitTimeoutMs = options.navCommitTimeoutMs ?? DEFAULT_NAV_COMMIT_TIMEOUT_MS;
    this.firstFrameFallbackMs = options.firstFrameFallbackMs ?? FIRST_FRAME_FALLBACK_MS;
    this.screencastAckMs = {
      interactive: options.screencastAckMs?.interactive ?? SCREENCAST_INTERACTIVE_ACK_MS,
      passive: options.screencastAckMs?.passive ?? SCREENCAST_PASSIVE_ACK_MS,
      loading: options.screencastAckMs?.loading ?? SCREENCAST_LOADING_ACK_MS,
    };
    this.disposeTimeoutMs = options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS;
    this.humanInputTimeoutMs = options.humanInputTimeoutMs ?? HUMAN_INPUT_TIMEOUT_MS;
  }

  async prewarm(options: { profile?: BrowserProfileScope; signal?: AbortSignal } = {}): Promise<void> {
    if (this.closed || this.disconnected || this.snapshotFenceCount > 0) return;
    // Nothing to warm: the first real use reports the refusal to the person.
    if (this.memoryMiB !== undefined && this.memoryMiB < MIN_BROWSER_MEMORY_MIB) return;
    if (this.prewarming) {
      await this.prewarming;
      return;
    }
    // Never restart (or race) a browser someone already started, whatever profile it runs.
    if (this.opening) {
      await this.opening.promise;
      return;
    }
    if (this.pipe && !this.pipe.closed) return;
    const run = (async () => {
      await this.ensurePipe(options.profile ?? "conversation", options.signal);
      // A round trip proves Chromium finished starting and is serving CDP.
      await this.cdpSend("Browser.getVersion", {}, undefined, options.signal);
    })();
    const tracked = run.finally(() => {
      if (this.prewarming === tracked) this.prewarming = undefined;
    });
    this.prewarming = tracked;
    await tracked;
  }

  private async ensurePipe(profile: BrowserProfileScope, signal?: AbortSignal, requester?: ConversationBrowserState): Promise<CdpPipe> {
    for (;;) {
      if (this.closed) throw new BrowserDriverError("not_running", "The browser has been closed.");
      if (this.memoryMiB !== undefined && this.memoryMiB < MIN_BROWSER_MEMORY_MIB) {
        throw new BrowserDriverError(
          "insufficient_memory",
          `This computer has ${this.memoryMiB} MiB of memory. Browser automation needs at least ${MIN_BROWSER_MEMORY_MIB} MiB (1024 MiB recommended).`,
        );
      }
      if (this.opening) {
        await this.opening.promise;
        continue;
      }
      if (this.pipe && !this.pipe.closed) {
        // Conversation-scoped sessions live in their own BrowserContexts, so they run fine in a browser launched
        // with the persistent bot profile. The reverse is not true: the bot profile is the default context of
        // the launch directory, so a browser launched for conversations must restart to serve it.
        if (profile !== "bot" || this.pipeProfile === "bot") return this.pipe;
        this.assertRestartable(requester);
        const stale = this.pipe;
        this.handlePipeClosed("restarting with the bot's saved profile");
        await stale.close().catch(() => {});
        continue;
      }
      const promise = (async () => {
        const baseDir = profile === "bot" ? "/data/browser/profile" : this.profileDir;
        const prepared = this.isolationHook?.prepareLaunch
          ? await this.isolationHook.prepareLaunch({ computerId: this.computerId, profile, userDataDir: baseDir })
          : { userDataDir: baseDir };
        const attachPipe = (pipe: CdpPipe) => {
          this.pipe = pipe;
          this.pipeProfile = profile;
          this.rxChunks = [];
          this.rxBytes = 0;
          this.unsubData = pipe.onData((chunk) => this.handleChunk(chunk));
          this.unsubClose = pipe.onClose((reason) => this.handlePipeClosed(reason));
        };
        let pipe = await this.openPipe(prepared.userDataDir, signal);
        if (this.closed) {
          // Closed while Chromium started (the computer is stopping): never adopt a browser nothing will close.
          await pipe.close().catch(() => {});
          throw new BrowserDriverError("not_running", "The browser has been closed.");
        }
        attachPipe(pipe);
        if (pipe.reused) {
          // Verify that Chromium surviving a VM memory resume still responds over CDP; relaunch fresh if not.
          try {
            const probeTimeout = AbortSignal.timeout(5_000);
            const probeSignal = signal ? AbortSignal.any([signal, probeTimeout]) : probeTimeout;
            await this.cdpSend("Browser.getVersion", {}, undefined, probeSignal);
          } catch (probeError) {
            if (signal?.aborted || this.closed) throw probeError;
            const stale = this.pipe;
            this.handlePipeClosed("resumed browser did not respond");
            await stale?.close().catch(() => {});
            pipe = await this.openPipe(prepared.userDataDir, signal);
            if (this.closed) {
              await pipe.close().catch(() => {});
              throw new BrowserDriverError("not_running", "The browser has been closed.");
            }
            attachPipe(pipe);
          }
        }
        return pipe;
      })().finally(() => {
        this.opening = undefined;
      });
      this.opening = { profile, promise };
      return promise;
    }
  }

  /** Refuses to restart Chromium while another conversation is mid-operation or under human control. */
  private assertRestartable(requester?: ConversationBrowserState): void {
    for (const conv of this.conversations.values()) {
      const busy = conv.claiming !== undefined
        || conv.mode === "human-control"
        || conv.mode === "returning-to-bot"
        || conv.inflightHumanInputs.size > 0
        || conv.screencastListeners.size > 0
        || (conv !== requester && conv.inflightBotOps.size > 0);
      if (busy) {
        throw new BrowserDriverError(
          "lifecycle_fenced",
          "The browser is busy in another conversation. Switching to the bot's saved browser profile needs a browser restart; try again when it is idle.",
        );
      }
    }
  }

  private handlePipeClosed(reason: string): void {
    this.unsubData?.();
    this.unsubClose?.();
    this.unsubData = undefined;
    this.unsubClose = undefined;
    this.pipe = undefined;
    this.pipeProfile = undefined;
    const error = new BrowserDriverError("not_running", `The browser disconnected (${scrubSecrets(reason)}).`);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    for (const conv of this.conversations.values()) {
      conv.tabs = [];
      conv.activeTabIndex = 0;
      // The BrowserContext died with the browser; a restarted Chromium needs a fresh one.
      conv.browserContextId = undefined;
      conv.postHandbackMask = undefined;
      conv.refs.clear();
      conv.sensitiveRefs.clear();
      conv.refsEpoch++;
      conv.screencastRunning = false;
      conv.unackedFrames = 0;
      conv.lastScreencastAckAt = 0;
      conv.screencastAckQueue = [];
      clearTimeout(conv.screencastAckTimer);
      conv.screencastAckTimer = undefined;
      conv.lastCapture = undefined;
      if (conv.pendingDcl) {
        const dcl = conv.pendingDcl;
        conv.pendingDcl = undefined;
        dcl.resolve();
      }
      conv.heldButtons.clear();
      conv.heldKeys.clear();
      for (const sub of [...conv.screencastListeners]) sub.close();
      conv.screencastListeners.clear();
      conv.claiming = undefined;
      conv.waitAbort?.abort();
      conv.waitAbort = undefined;
      if (conv.pendingNav) {
        const nav = conv.pendingNav;
        conv.pendingNav = undefined;
        nav.cleanup();
        nav.reject(error);
      }
      if (conv.mode === "human-control" || conv.mode === "returning-to-bot") {
        conv.mode = "idle";
        conv.controllerSession = undefined;
        conv.controllerUserId = undefined;
        conv.consentOrigin = undefined;
        conv.consentTargetId = undefined;
        conv.consentPendingOrigin = undefined;
        conv.epoch++;
      }
    }
    this.sessionToConv.clear();
    for (const sessionId of new Set([...this.guardWorlds.keys(), ...this.guardCreations.keys()])) this.invalidateGuardWorlds(sessionId);
  }

  /** Forgets cached isolated worlds of a tab session: all of them, or those of one frame or one context id. */
  private invalidateGuardWorlds(sessionId: string, only?: { frameId?: string; contextId?: number }): void {
    const worlds = this.guardWorlds.get(sessionId);
    let frameId = only?.frameId;
    if (only?.contextId !== undefined) {
      // A context we never cached may be one being created right now, in an unknown frame: count it for all.
      frameId = [...(worlds ?? [])].find(([, world]) => world.contextId === only.contextId)?.[0];
    }
    for (const creation of this.guardCreations.get(sessionId) ?? []) {
      if (frameId === undefined || creation.frameId === frameId) creation.changed = true;
    }
    if (frameId === undefined) {
      this.guardWorlds.delete(sessionId);
      return;
    }
    worlds?.delete(frameId);
    if (worlds?.size === 0) this.guardWorlds.delete(sessionId);
  }

  private handleChunk(chunk: Uint8Array): void {
    const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (this.rxBytes + incoming.byteLength > MAX_CDP_BUFFER_BYTES) {
      this.rxChunks = [];
      this.rxBytes = 0;
      void this.pipe?.close();
      return;
    }
    let start = 0;
    for (;;) {
      const nul = incoming.indexOf(0, start);
      if (nul === -1) {
        if (start < incoming.byteLength) {
          const tail = start === 0 ? incoming : incoming.subarray(start);
          this.rxChunks.push(tail);
          this.rxBytes += tail.byteLength;
        }
        break;
      }
      let frameBuf: Buffer;
      if (this.rxChunks.length === 0) {
        frameBuf = incoming.subarray(start, nul);
      } else {
        if (nul > start) {
          const piece = incoming.subarray(start, nul);
          this.rxChunks.push(piece);
          this.rxBytes += piece.byteLength;
        }
        frameBuf = Buffer.concat(this.rxChunks, this.rxBytes);
        this.rxChunks = [];
        this.rxBytes = 0;
      }
      start = nul + 1;
      if (frameBuf.byteLength === 0) continue;
      const frame = frameBuf.toString("utf8");
      let msg: CdpResponse;
      try {
        msg = JSON.parse(frame) as CdpResponse;
      } catch {
        continue;
      }
      this.handleCdpMessage(msg);
    }
  }

  private handleCdpMessage(msg: CdpResponse): void {
    if (typeof msg.id === "number") {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new BrowserDriverError("protocol", scrubSecrets(msg.error.message ?? "CDP command failed.")));
      } else {
        waiter.resolve(msg.result ?? {});
      }
      return;
    }
    if (!msg.method) return;
    if (!msg.sessionId) {
      // Browser-level target events: a tab closed by the page (window.close), crashed out, or was detached.
      if (msg.method === "Target.detachedFromTarget" || msg.method === "Target.targetDestroyed") {
        const params = msg.params as { sessionId?: string; targetId?: string } | undefined;
        this.forgetTarget(params?.sessionId, params?.targetId);
      }
      return;
    }
    this.trackGuardWorldInvalidation(msg.sessionId, msg.method, msg.params);
    const conv = this.sessionToConv.get(msg.sessionId);
    if (!conv) return;
    const tab = conv.tabs.find((t) => t.sessionId === msg.sessionId);

    if (msg.method === "Page.frameNavigated") {
      const frame = msg.params?.frame as { id?: string; parentId?: string; url?: string; urlFragment?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === "string" && tab) {
        if (typeof frame.id === "string") tab.mainFrameId = frame.id;
        const nextOrigin = authoritativeOriginOf(frame.url);
        tab.url = frame.url + (frame.urlFragment ?? "");
        tab.origin = nextOrigin;
        conv.refs.clear();
        conv.sensitiveRefs.clear();
        conv.refsEpoch++;
        // Leaving the handback origin in the handback tab ends the post-handback masking window.
        const mask = conv.postHandbackMask;
        if (mask && mask.targetId === tab.targetId && mask.origin !== nextOrigin) conv.postHandbackMask = undefined;
        // Cross-origin top-level navigation during human takeover pauses input until the controller
        // explicitly confirms the new origin (keeps the IdP/payment page private to the controller!).
        if (conv.mode === "human-control" && conv.consentOrigin !== undefined && nextOrigin !== conv.consentOrigin) {
          conv.consentPendingOrigin = nextOrigin;
          void this.releaseHeldInputs(conv, tab);
        }
        if (conv.pendingNav?.tabSessionId === tab.sessionId) {
          const nav = conv.pendingNav;
          conv.pendingNav = undefined;
          nav.cleanup();
          nav.resolve();
        }
      }
      return;
    }

    if (msg.method === "Page.navigatedWithinDocument" && tab) {
      const frameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : undefined;
      const url = typeof msg.params?.url === "string" ? msg.params.url : undefined;
      if (!tab.mainFrameId || !frameId || frameId === tab.mainFrameId) {
        if (url !== undefined) {
          const nextOrigin = authoritativeOriginOf(url);
          tab.url = url;
          tab.origin = nextOrigin;
          if (conv.mode === "human-control" && conv.consentOrigin !== undefined && nextOrigin !== conv.consentOrigin) {
            conv.consentPendingOrigin = nextOrigin;
            void this.releaseHeldInputs(conv, tab);
          }
        }
        if (conv.pendingNav?.tabSessionId === tab.sessionId) {
          const nav = conv.pendingNav;
          conv.pendingNav = undefined;
          nav.cleanup();
          nav.resolve();
        }
      }
      return;
    }

    if (msg.method === "Page.frameStartedLoading" && tab) {
      const frameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : undefined;
      if (!tab.mainFrameId || !frameId || frameId === tab.mainFrameId) {
        tab.loading = true;
        if (conv.pendingNav?.tabSessionId === tab.sessionId) {
          conv.pendingNav.started = true;
        }
      }
      return;
    }

    if ((msg.method === "Page.domContentEventFired" || msg.method === "Page.loadEventFired") && tab) {
      if (msg.method === "Page.loadEventFired") tab.loading = false;
      if (conv.pendingDcl?.tabSessionId === tab.sessionId) {
        const dcl = conv.pendingDcl;
        conv.pendingDcl = undefined;
        dcl.resolve();
      }
      return;
    }

    if (msg.method === "Page.frameStoppedLoading" && tab) {
      const frameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : undefined;
      if (!tab.mainFrameId || !frameId || frameId === tab.mainFrameId) {
        tab.loading = false;
        if (conv.pendingNav?.tabSessionId === tab.sessionId && conv.pendingNav.started) {
          const nav = conv.pendingNav;
          conv.pendingNav = undefined;
          nav.cleanup();
          nav.resolve();
        }
      }
      return;
    }

    if ((msg.method === "Page.frameRequestedNavigation" || msg.method === "Page.frameStartedNavigating") && tab) {
      const frameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : undefined;
      const url = typeof msg.params?.url === "string" ? msg.params.url : undefined;
      if ((!tab.mainFrameId || !frameId || frameId === tab.mainFrameId) && url !== undefined) {
        const nextOrigin = authoritativeOriginOf(url);
        if (conv.mode === "human-control" && conv.consentOrigin !== undefined && nextOrigin !== conv.consentOrigin) {
          conv.consentPendingOrigin = nextOrigin;
          void this.releaseHeldInputs(conv, tab);
        }
      }
      return;
    }

    if (msg.method === "Page.screencastFrame" && tab) {
      const params = msg.params as { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number; timestamp?: number }; sessionId?: number } | undefined;
      const frameSessionId = params?.sessionId;
      const base64 = params?.data;
      if (!base64 || typeof frameSessionId !== "number") return;
      // Pixels from the handback transition are never delivered (the redacted handback capture replaces them), and
      // frames beyond the in-flight limit are dropped. Every frame is still ACKed, through the paced queue.
      const deliver = conv.mode !== "returning-to-bot" && conv.unackedFrames < MAX_UNACKED_SCREENCAST;
      conv.unackedFrames++;
      conv.screencastAckQueue.push({ tabSessionId: tab.sessionId, frameSessionId });
      if (deliver) {
        const jpeg = Buffer.from(base64, "base64");
        const frame: ScreenFrame = {
          seq: ++conv.screencastSeq,
          w: params?.metadata?.deviceWidth ?? BROWSER_VIEWPORT.width,
          h: params?.metadata?.deviceHeight ?? BROWSER_VIEWPORT.height,
          ts: this.now(),
          mode: conv.mode,
          url: tab.url,
          origin: tab.origin,
          title: tab.title,
          targetId: tab.targetId,
          jpeg: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
        };
        // While a claim is in flight or a person has control, frames are private to that controller.
        const privateTo = conv.claiming
          ? { session: conv.claiming.controllerSession, userId: conv.claiming.userId }
          : conv.mode === "human-control"
            ? { session: conv.controllerSession, userId: conv.controllerUserId }
            : undefined;
        for (const sub of [...conv.screencastListeners]) {
          if (privateTo && !subscriberMatches(sub, privateTo.session, privateTo.userId)) {
            sub.close();
            continue;
          }
          try {
            sub.send(frame);
          } catch {
            // Individual viewer failure does not block others.
          }
        }
      }
      this.pumpScreencastAcks(conv);
    }
  }

  /** Minimum interval before the next screencast ACK for a tab, from who is looking and whether it is loading. */
  private screencastAckIntervalMs(conv: ConversationBrowserState, tabSessionId: string): number {
    const steady = conv.mode === "human-control" || conv.claiming !== undefined
      ? this.screencastAckMs.interactive
      : this.screencastAckMs.passive;
    const loading = conv.tabs.find((t) => t.sessionId === tabSessionId)?.loading === true;
    return loading ? Math.max(steady, this.screencastAckMs.loading) : steady;
  }

  /**
   * Sends queued screencast ACKs no faster than the pacing interval. Chromium renders and encodes the next frame
   * only once it has an ACK, so this caps the guest's software JPEG encoding rate during scrolling or animation
   * (and lets a loading page have the CPU). Every queued ACK is eventually sent.
   */
  private pumpScreencastAcks(conv: ConversationBrowserState): void {
    if (conv.screencastAckTimer !== undefined) return;
    const next = conv.screencastAckQueue[0];
    if (!next) return;
    const waitMs = conv.lastScreencastAckAt + this.screencastAckIntervalMs(conv, next.tabSessionId) - this.now();
    if (waitMs > 0) {
      conv.screencastAckTimer = setTimeout(() => {
        conv.screencastAckTimer = undefined;
        this.pumpScreencastAcks(conv);
      }, waitMs);
      conv.screencastAckTimer.unref?.();
      return;
    }
    conv.screencastAckQueue.shift();
    conv.lastScreencastAckAt = this.now();
    void this.cdpSend("Page.screencastFrameAck", { sessionId: next.frameSessionId }, next.tabSessionId)
      .catch(() => {})
      .finally(() => {
        conv.unackedFrames = Math.max(0, conv.unackedFrames - 1);
      });
    this.pumpScreencastAcks(conv);
  }

  /**
   * Isolated worlds die with their document. The Runtime domain stays disabled (its events are noisy), so its
   * context events rarely arrive; navigation and frame events cover the rest, and the token planted in each world
   * catches anything missed (see `evaluateInGuardWorld`).
   */
  private trackGuardWorldInvalidation(sessionId: string, method: string, params: Record<string, unknown> | undefined): void {
    switch (method) {
      case "Page.frameNavigated": {
        const frame = params?.frame as { id?: unknown; parentId?: unknown } | undefined;
        if (frame?.parentId === undefined || typeof frame.id !== "string") this.invalidateGuardWorlds(sessionId);
        else this.invalidateGuardWorlds(sessionId, { frameId: frame.id });
        return;
      }
      case "Page.frameDetached":
        if (typeof params?.frameId === "string") this.invalidateGuardWorlds(sessionId, { frameId: params.frameId });
        else this.invalidateGuardWorlds(sessionId);
        return;
      case "Runtime.executionContextDestroyed":
        if (typeof params?.executionContextId === "number") this.invalidateGuardWorlds(sessionId, { contextId: params.executionContextId });
        else this.invalidateGuardWorlds(sessionId);
        return;
      case "Runtime.executionContextsCleared":
      case "Inspector.targetCrashed":
        this.invalidateGuardWorlds(sessionId);
        return;
    }
  }

  /** Drops a tab whose target went away, keeping the active index pointing at a surviving tab. */
  private forgetTarget(sessionId: string | undefined, targetId: string | undefined): void {
    for (const conv of this.conversations.values()) {
      const index = conv.tabs.findIndex((t) => (sessionId !== undefined && t.sessionId === sessionId) || (targetId !== undefined && t.targetId === targetId));
      if (index === -1) continue;
      const [removed] = conv.tabs.splice(index, 1);
      if (removed) {
        this.sessionToConv.delete(removed.sessionId);
        this.invalidateGuardWorlds(removed.sessionId);
        if (conv.pendingNav?.tabSessionId === removed.sessionId) {
          const nav = conv.pendingNav;
          conv.pendingNav = undefined;
          nav.cleanup();
          nav.reject(new BrowserDriverError("consent_invalidated", "The active browser tab closed during navigation."));
        }
      }
      if (index < conv.activeTabIndex) conv.activeTabIndex--;
      conv.activeTabIndex = Math.max(0, Math.min(conv.activeTabIndex, conv.tabs.length - 1));
      conv.refs.clear();
      conv.sensitiveRefs.clear();
      conv.refsEpoch++;
      if (removed && conv.postHandbackMask?.targetId === removed.targetId) conv.postHandbackMask = undefined;
      return;
    }
  }

  private async cdpSend(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    signal?: AbortSignal,
    options?: { timeoutMs?: number; timeoutCode?: BrowserDriverError["code"]; timeoutMessage?: string },
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const pipe = this.pipe;
    if (!pipe || pipe.closed) throw new BrowserDriverError("not_running", "The browser CDP pipe is not open.");
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    const bytes = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0])]);
    const timeoutMs = options?.timeoutMs ?? CDP_CALL_TIMEOUT_MS;
    const timeoutCode = options?.timeoutCode ?? "protocol";
    const timeoutMessage = options?.timeoutMessage ?? `Browser command ${method} timed out.`;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        }
      };
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          signal?.removeEventListener("abort", onAbort);
          reject(new BrowserDriverError(timeoutCode, timeoutMessage));
        }
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });
      void pipe.write(bytes).catch((err) => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private getOrCreateConvState(conversationId: string, profile: BrowserProfileScope): ConversationBrowserState {
    let state = this.conversations.get(conversationId);
    if (state) {
      // Map order doubles as LRU order: move to the most recently used end.
      this.conversations.delete(conversationId);
      this.conversations.set(conversationId, state);
      return state;
    }
    if (this.conversations.size >= MAX_CONVERSATIONS) this.evictIdleConversation();
    const rememberedEpoch = this.evictedEpochs.get(conversationId) ?? 0;
    this.evictedEpochs.delete(conversationId);
    state = {
      conversationId,
      profile,
      tabs: [],
      activeTabIndex: 0,
      refsEpoch: 0,
      refs: new Map(),
      sensitiveRefs: new Set(),
      epoch: rememberedEpoch,
      mode: "idle",
      inflightBotOps: new Set(),
      inflightHumanInputs: new Set(),
      opChain: Promise.resolve(),
      humanInputChain: Promise.resolve(),
      heldButtons: new Set(),
      heldKeys: new Set(),
      screencastListeners: new Set(),
      screencastRunning: false,
      screencastSeq: 0,
      unackedFrames: 0,
      lastScreencastAckAt: 0,
      screencastAckQueue: [],
    };
    this.conversations.set(conversationId, state);
    return state;
  }

  private static isIdle(conv: ConversationBrowserState): boolean {
    return conv.mode === "idle"
      && conv.claiming === undefined
      && conv.inflightBotOps.size === 0
      && conv.inflightHumanInputs.size === 0
      && conv.screencastListeners.size === 0
      && conv.waitAbort === undefined;
  }

  /** Disposes the least recently used idle conversation (its tabs and BrowserContext). Busy ones are never evicted. */
  private evictIdleConversation(): void {
    for (const [conversationId, conv] of this.conversations) {
      if (!BrowserDriver.isIdle(conv)) continue;
      this.conversations.delete(conversationId);
      this.evictedEpochs.set(conversationId, conv.epoch);
      if (this.evictedEpochs.size > MAX_EVICTED_EPOCHS) {
        const oldest = this.evictedEpochs.keys().next().value;
        if (oldest !== undefined) this.evictedEpochs.delete(oldest);
      }
      void this.disposeConversation(conv);
      return;
    }
  }

  private async disposeConversation(conv: ConversationBrowserState, strict = false): Promise<void> {
    const tabs = conv.tabs;
    conv.tabs = [];
    for (const tab of tabs) {
      this.sessionToConv.delete(tab.sessionId);
      this.invalidateGuardWorlds(tab.sessionId);
    }
    if (!this.pipe || this.pipe.closed) return;
    const work: Promise<unknown>[] = tabs.map((tab) => {
      const req = this.cdpSend("Target.closeTarget", { targetId: tab.targetId });
      return strict ? req : req.catch(() => {});
    });
    if (conv.browserContextId) {
      const contextId = conv.browserContextId;
      conv.browserContextId = undefined;
      const req = this.cdpSend("Target.disposeBrowserContext", { browserContextId: contextId });
      work.push(strict ? req : req.catch(() => {}));
    }
    await Promise.all(work);
  }

  private async ensureActiveTab(state: ConversationBrowserState, signal?: AbortSignal): Promise<TargetTabState> {
    await this.ensurePipe(state.profile, signal, state);
    if (state.tabs.length > 0) {
      return state.tabs[state.activeTabIndex] ?? state.tabs[0]!;
    }
    if (state.profile === "conversation" && !state.browserContextId) {
      const ctxRes = await this.cdpSend("Target.createBrowserContext", { disposeOnDetach: true }, undefined, signal);
      state.browserContextId = String(ctxRes.browserContextId ?? "");
    }
    const created = await this.openTab(state, "about:blank", signal);
    return created;
  }

  private async openTab(state: ConversationBrowserState, url: string, signal?: AbortSignal): Promise<TargetTabState> {
    if (state.tabs.length >= MAX_TABS_PER_CONVERSATION) {
      // Evict the oldest tab that is not the active one.
      const evictIndex = state.activeTabIndex === 0 ? 1 : 0;
      const [evicted] = state.tabs.splice(evictIndex, 1);
      if (evicted) {
        this.sessionToConv.delete(evicted.sessionId);
        this.invalidateGuardWorlds(evicted.sessionId);
        void this.cdpSend("Target.closeTarget", { targetId: evicted.targetId }).catch(() => {});
        if (evictIndex < state.activeTabIndex) state.activeTabIndex--;
      }
    }
    const createRes = await this.cdpSend(
      "Target.createTarget",
      {
        url,
        ...(state.browserContextId ? { browserContextId: state.browserContextId } : {}),
      },
      undefined,
      signal,
    );
    const targetId = String(createRes.targetId ?? "");
    const attachRes = await this.cdpSend("Target.attachToTarget", { targetId, flatten: true }, undefined, signal);
    const sessionId = String(attachRes.sessionId ?? "");
    await Promise.all([
      this.cdpSend("Page.enable", {}, sessionId, signal),
      this.cdpSend(
        "Emulation.setDeviceMetricsOverride",
        { width: BROWSER_VIEWPORT.width, height: BROWSER_VIEWPORT.height, deviceScaleFactor: 1, mobile: false },
        sessionId,
        signal,
      ),
      // Reduce CSS animations on guest tabs (best-effort for mocks). The Network domain stays disabled: enabling
      // it streams every request's events over the pipe. Trackers are blocked by Chromium's launch flags instead.
      this.cdpSend(
        "Emulation.setEmulatedMedia",
        { features: [{ name: "prefers-reduced-motion", value: "reduce" }] },
        sessionId,
        signal,
      ).catch(() => {}),
    ]);
    const tab: TargetTabState = {
      targetId,
      sessionId,
      url,
      origin: authoritativeOriginOf(url),
      title: "",
    };
    state.tabs.push(tab);
    state.activeTabIndex = state.tabs.length - 1;
    this.sessionToConv.set(sessionId, state);
    return tab;
  }

  private assertBotFence(state: ConversationBrowserState, fence: BrowserFence): void {
    if (this.disconnected || this.snapshotFenceCount > 0) {
      throw new BrowserDriverError("lifecycle_fenced", "The browser is briefly paused for a snapshot or lifecycle transition.");
    }
    if (fence.actor !== "bot") {
      throw new BrowserDriverError("stale_fence", "Expected a bot fence for this operation.");
    }
    if (state.claiming !== undefined || state.mode === "human-control" || state.mode === "returning-to-bot" || fence.epoch < state.epoch) {
      throw new BrowserDriverError("stale_fence", "A person has control of the browser; bot action rejected.");
    }
    const active = state.tabs[state.activeTabIndex];
    if (fence.targetId && active && fence.targetId !== active.targetId) {
      throw new BrowserDriverError("stale_fence", "Target changed; bot action rejected.");
    }
  }

  private assertHumanFence(state: ConversationBrowserState, fence: BrowserFence, options: { allowVerifiedCrossOriginPointer?: boolean } = {}): void {
    if (this.disconnected) {
      throw new BrowserDriverError("lifecycle_fenced", "The browser is disconnecting.");
    }
    if (state.claiming !== undefined || fence.actor !== "human" || state.mode !== "human-control") {
      throw new BrowserDriverError("stale_fence", "Human takeover is not active for this browser session.");
    }
    if (fence.epoch !== state.epoch) {
      throw new BrowserDriverError("stale_fence", "Stale browser control epoch.");
    }
    if (!state.controllerSession || fence.controllerSession !== state.controllerSession) {
      throw new BrowserDriverError("stale_fence", "Controller session does not match the active takeover.");
    }
    if (state.controllerUserId && fence.userId !== state.controllerUserId) {
      throw new BrowserDriverError("stale_fence", "Only the current controller can send browser input.");
    }
    const active = state.tabs[state.activeTabIndex];
    if (fence.targetId && active && fence.targetId !== active.targetId) {
      throw new BrowserDriverError("stale_fence", "Target changed; human input rejected.");
    }
    if (state.consentTargetId !== undefined && active && active.targetId !== state.consentTargetId) {
      throw new BrowserDriverError("consent_invalidated", "The active browser tab changed during takeover. Confirm the new tab before continuing.");
    }
    if (state.consentPendingOrigin !== undefined || (state.consentOrigin !== undefined && active && active.origin !== state.consentOrigin)) {
      const nextOrigin = state.consentPendingOrigin ?? active?.origin ?? "unknown";
      state.consentPendingOrigin = nextOrigin;
      const unverified = nextOrigin === "unverified-origin" || nextOrigin === "pending-navigation" || nextOrigin === "unknown";
      // Allow pointer/wheel browsing on a verified cross-origin destination (e.g. clicking an HN link);
      // typing/keys and any failed/unverified navigation still fail closed with consent_invalidated.
      if (options.allowVerifiedCrossOriginPointer && !unverified) return;
      if (active) void this.releaseHeldInputs(state, active);
      throw new BrowserDriverError(
        "consent_invalidated",
        `The page navigated to a different origin (${nextOrigin}) during takeover. Confirm the new origin to continue typing.`,
      );
    }
  }

  private async getFrameTree(tab: TargetTabState, signal?: AbortSignal): Promise<FrameTreeNode & { frame: { id: string; url: string } }> {
    const res = await this.cdpSend("Page.getFrameTree", {}, tab.sessionId, signal);
    const tree = res.frameTree as FrameTreeNode | undefined;
    if (!tree?.frame || typeof tree.frame.id !== "string" || typeof tree.frame.url !== "string") {
      throw new BrowserDriverError("protocol", "The browser did not report the page's frames.");
    }
    return tree as FrameTreeNode & { frame: { id: string; url: string } };
  }

  /**
   * Reads the committed top-level URL from the browser's own frame tree. Nothing here runs in the page, so
   * page scripts cannot spoof the origin used for consent binding.
   */
  private async refreshTabMetadata(tab: TargetTabState, signal?: AbortSignal, strict = false, readTitle = true): Promise<boolean> {
    // The title is display text the page controls either way; a failed read keeps the previous one.
    const titleRead = readTitle
      ? this.cdpSend("Target.getTargetInfo", { targetId: tab.targetId }, undefined, signal).catch(() => undefined)
      : undefined;
    let tree: Awaited<ReturnType<BrowserDriver["getFrameTree"]>>;
    try {
      tree = await this.getFrameTree(tab, signal);
    } catch (error) {
      if (!strict) return false;
      throw new BrowserDriverError(
        "consent_invalidated",
        "Could not verify the current page origin. Reload the page and try again.",
        { cause: error },
      );
    }
    tab.mainFrameId = tree.frame.id;
    tab.url = tree.frame.url + (tree.frame.urlFragment ?? "");
    tab.origin = authoritativeOriginOf(tab.url);
    const info = await titleRead;
    const title = (info?.targetInfo as { title?: unknown } | undefined)?.title;
    if (typeof title === "string") tab.title = title;
    return true;
  }

  /** Creates a fresh isolated world in a frame: page scripts cannot reach its globals or prototypes. */
  private async createIsolatedContext(tab: TargetTabState, frameId: string, signal?: AbortSignal): Promise<number> {
    const world = await this.cdpSend(
      "Page.createIsolatedWorld",
      { frameId, worldName: "botyard-guard", grantUniversalAccess: false },
      tab.sessionId,
      signal,
    );
    if (typeof world.executionContextId !== "number") {
      throw new BrowserDriverError("protocol", "The browser did not create an isolated script context.");
    }
    return world.executionContextId;
  }

  private async evaluateInContext(tab: TargetTabState, contextId: number, expression: string, signal?: AbortSignal): Promise<unknown> {
    const res = await this.cdpSend("Runtime.evaluate", { expression, contextId, returnByValue: true }, tab.sessionId, signal);
    if (res.exceptionDetails) throw new BrowserDriverError("protocol", "An in-page browser check failed.");
    return (res.result as { value?: unknown } | undefined)?.value;
  }

  /**
   * Evaluates an in-page check in an isolated world of the tab's main frame, reusing the world from the previous
   * check when it is still alive. Each world carries a random token planted when it was created, and every reuse
   * verifies it first: a cached context id that now names some other world (its document was replaced, even
   * without an event telling us) answers GUARD_STALE or fails, never the check's answer, and a fresh world is used.
   */
  private async evaluateInGuardWorld(tab: TargetTabState, script: string, signal?: AbortSignal): Promise<unknown> {
    const cached = tab.mainFrameId !== undefined ? this.guardWorlds.get(tab.sessionId)?.get(tab.mainFrameId) : undefined;
    if (cached) {
      let value: unknown = GUARD_STALE;
      try {
        value = await this.evaluateInContext(tab, cached.contextId, guardedScript(cached.token, false, script), signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        // The context is gone with its document: fall through to a fresh world.
      }
      if (value !== GUARD_STALE) return value;
      this.invalidateGuardWorlds(tab.sessionId, { contextId: cached.contextId });
    }
    for (let attempt = 1; ; attempt++) {
      const tree = await this.getFrameTree(tab, signal);
      const creation = { frameId: tree.frame.id, changed: false };
      let creations = this.guardCreations.get(tab.sessionId);
      if (!creations) {
        creations = new Set();
        this.guardCreations.set(tab.sessionId, creations);
      }
      creations.add(creation);
      try {
        const contextId = await this.createIsolatedContext(tab, creation.frameId, signal);
        // The frame's document was replaced while the world was being created: the id may already name another
        // world, and the token is not planted yet to tell. Start over rather than evaluate there.
        if (creation.changed) {
          if (attempt < 3) continue;
          throw new BrowserDriverError("protocol", "The page kept changing while it was being checked.");
        }
        const token = randomBytes(16).toString("hex");
        const value = await this.evaluateInContext(tab, contextId, guardedScript(token, true, script), signal);
        if (!creation.changed && this.sessionToConv.has(tab.sessionId)) {
          let worlds = this.guardWorlds.get(tab.sessionId);
          if (!worlds) {
            worlds = new Map();
            this.guardWorlds.set(tab.sessionId, worlds);
          }
          worlds.set(creation.frameId, { contextId, token });
        }
        return value;
      } finally {
        creations.delete(creation);
        if (creations.size === 0 && this.guardCreations.get(tab.sessionId) === creations) this.guardCreations.delete(tab.sessionId);
      }
    }
  }

  /**
   * Two independent guards, both failing closed: the focused element as seen from an isolated world (open
   * shadow roots, same-origin frames; cross-origin frames count as sensitive), and the accessibility tree's
   * focused node, which also sees inside closed shadow roots. Both are read together; only two positive
   * "not sensitive" answers let typing through.
   */
  private async isSensitiveFieldFocused(tab: TargetTabState, signal?: AbortSignal): Promise<boolean> {
    try {
      const [focused, ax] = await Promise.all([
        this.evaluateInGuardWorld(tab, SENSITIVE_ACTIVE_ELEMENT_SCRIPT, signal),
        this.cdpSend("Accessibility.getFullAXTree", {}, tab.sessionId, signal),
      ]);
      if (focused !== false) return true;
      if (!Array.isArray(ax.nodes)) return true;
      return axFocusedIsSensitive(ax.nodes as RawAxNode[]);
    } catch (error) {
      if (signal?.aborted) throw error;
      // Fail closed: if we cannot verify the active element, refuse bot typing/keystrokes.
      return true;
    }
  }

  /** Active post-handback masking for a screenshot of this tab, or undefined. Expires by time, count or origin. */
  private postHandbackMaskFor(state: ConversationBrowserState, tab: TargetTabState): RedactionMode | undefined {
    const mask = state.postHandbackMask;
    if (!mask) return undefined;
    if (this.now() >= mask.until || mask.shotsLeft <= 0) {
      state.postHandbackMask = undefined;
      return undefined;
    }
    if (mask.targetId !== tab.targetId) return undefined;
    if (mask.origin !== tab.origin) {
      state.postHandbackMask = undefined;
      return undefined;
    }
    return "fields";
  }

  /** Viewport rectangles (CSS px) of accessibility nodes to mask; these include fields inside closed shadow roots. */
  private async axNodeRects(tab: TargetTabState, nodeIds: number[], signal?: AbortSignal): Promise<number[][]> {
    if (nodeIds.length > MAX_AX_MASK_NODES) {
      throw new BrowserDriverError("protocol", "Too many sensitive fields to redact reliably.");
    }
    const rects: number[][] = [];
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < nodeIds.length) {
        const backendNodeId = nodeIds[next++]!;
        let res: Record<string, unknown>;
        try {
          res = await this.cdpSend("DOM.getBoxModel", { backendNodeId }, tab.sessionId, signal);
        } catch (error) {
          // A node that is not rendered has no box and cannot appear in the screenshot.
          if (error instanceof BrowserDriverError && /box model/i.test(error.message)) continue;
          failed = true;
          throw error;
        }
        const quad = (res.model as { border?: number[] } | undefined)?.border;
        if (!quad || quad.length < 8 || quad.some((n) => !Number.isFinite(n))) {
          failed = true;
          throw new BrowserDriverError("protocol", "The browser reported an unusable field position.");
        }
        const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
        const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        rects.push([left, top, Math.max(...xs) - left, Math.max(...ys) - top]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(AX_RECT_CONCURRENCY, nodeIds.length) }, worker));
    return rects;
  }

  /**
   * Captures a screenshot with every sensitive field, the focused editable element and every uninspectable
   * (cross-origin) frame painted over server-side. Mask positions are collected from an isolated world before
   * and after the capture and unioned, so content that moves or appears during the round-trips is still
   * covered; a navigation or frame change during capture fails closed. Returns undefined when redaction
   * cannot be guaranteed: the caller then omits the screenshot.
   */
  private async captureMaskedScreenshot(tab: TargetTabState, axMaskNodeIds: number[], signal?: AbortSignal): Promise<Uint8Array | undefined> {
    try {
      const before = await this.getFrameTree(tab, signal);
      const contextId = await this.createIsolatedContext(tab, before.frame.id, signal);
      const [firstScan, axRects] = await Promise.all([
        this.evaluateInContext(tab, contextId, REDACTION_COLLECT_SCRIPT, signal),
        this.axNodeRects(tab, axMaskNodeIds, signal),
      ]);
      const first = parseRedactionRects(firstScan);
      const shot = await this.cdpSend("Page.captureScreenshot", { format: "jpeg", quality: 60 }, tab.sessionId, signal);
      const second = parseRedactionRects(await this.evaluateInContext(tab, contextId, REDACTION_COLLECT_SCRIPT, signal));
      const after = await this.getFrameTree(tab, signal);
      if (frameSignature(before) !== frameSignature(after)) return undefined;
      if (typeof shot.data !== "string" || shot.data.length === 0) return undefined;
      const masked = await compositeRedactions(Buffer.from(shot.data, "base64"), [
        first,
        second,
        { w: first.w, h: first.h, rects: axRects },
      ]);
      return new Uint8Array(masked.buffer, masked.byteOffset, masked.byteLength);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
  }

  private async capturePlainScreenshot(tab: TargetTabState, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    const shotRes = await this.cdpSend("Page.captureScreenshot", { format: "jpeg", quality: 60 }, tab.sessionId, signal);
    if (typeof shotRes.data !== "string" || shotRes.data.length === 0) return undefined;
    const buf = Buffer.from(shotRes.data, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  /**
   * Reads page metadata, the accessibility tree and (when asked) a screenshot. Independent reads go out together.
   * `reuse` is a text-only capture of this same page moments ago: its AX result stands in for a fresh one when
   * nothing observable changed since (same refs epoch, URL and redaction mode).
   */
  private async captureObservation(
    state: ConversationBrowserState,
    tab: TargetTabState,
    options: { screenshot: boolean; redact?: boolean; signal?: AbortSignal; reuse?: ReusableCapture },
  ): Promise<BrowserObservation> {
    const signal = options.signal;
    state.lastCapture = undefined;
    // Without a pending handback mask the screenshot needs no redaction, so it can be taken alongside the rest.
    const plainShotNow = options.screenshot && !options.redact && state.postHandbackMask === undefined;
    const reuse = options.reuse;
    const [, axNow, shotNow] = await Promise.all([
      this.refreshTabMetadata(tab, signal),
      reuse ? undefined : this.cdpSend("Accessibility.getFullAXTree", {}, tab.sessionId, signal),
      plainShotNow ? this.capturePlainScreenshot(tab, signal) : undefined,
    ]);
    // Within the post-handback window field values stay hidden in text too: what a person typed (an
    // unlabelled OTP box, say) must not reappear in the bot's next snapshot.
    const mode: RedactionMode | undefined = options.redact ? "handback" : this.postHandbackMaskFor(state, tab);

    let text: string;
    let maskNodeIds: number[];
    if (reuse && reuse.mode === mode && reuse.url === tab.url && reuse.refsEpoch === state.refsEpoch && reuse.targetId === tab.targetId) {
      ({ text, maskNodeIds } = reuse);
    } else {
      const axRes = axNow ?? await this.cdpSend("Accessibility.getFullAXTree", {}, tab.sessionId, signal);
      const nodes = Array.isArray(axRes.nodes) ? (axRes.nodes as RawAxNode[]) : [];
      const formatted = formatAxTree(nodes, MAX_AX_TEXT_CHARS, { redactValues: mode !== undefined });
      text = mode === "handback" ? scrubRedactedText(formatted.text) : formatted.text;
      maskNodeIds = formatted.maskNodeIds;
      state.refs = formatted.refs;
      state.sensitiveRefs = formatted.sensitiveRefs;
      state.refsEpoch++;
    }

    let screenshot: Uint8Array | undefined;
    let screenshotRedacted = true;
    if (options.screenshot) {
      if (mode) {
        screenshot = await this.captureMaskedScreenshot(tab, maskNodeIds, signal);
        screenshotRedacted = screenshot !== undefined;
        if (mode === "fields" && state.postHandbackMask) state.postHandbackMask.shotsLeft--;
      } else {
        screenshot = plainShotNow ? shotNow : await this.capturePlainScreenshot(tab, signal);
      }
    } else if (!options.redact) {
      state.lastCapture = { at: this.now(), refsEpoch: state.refsEpoch, targetId: tab.targetId, url: tab.url, mode, text, maskNodeIds };
    }

    // A handback view never carries query strings, fragments or code-like title text.
    const shownUrl = (raw: string) => (mode === "handback" ? sanitizePageUrl(raw) ?? authoritativeOriginOf(raw) : raw);
    const shownTitle = (raw: string) => (mode === "handback" ? scrubRedactedText(raw) : raw);
    const tabs: BrowserTab[] = state.tabs.map((t, index) => ({
      index,
      title: shownTitle(t.title),
      url: shownUrl(t.url),
      active: index === state.activeTabIndex,
    }));
    return {
      url: shownUrl(tab.url),
      origin: tab.origin,
      title: shownTitle(tab.title),
      targetId: tab.targetId,
      tabs,
      text,
      refsEpoch: state.refsEpoch,
      ...(screenshot ? { screenshot } : {}),
      width: BROWSER_VIEWPORT.width,
      height: BROWSER_VIEWPORT.height,
      scale: 1,
      // `redacted: false` means the screenshot was withheld because masking could not be guaranteed.
      ...(mode === "handback" ? { redacted: screenshotRedacted } : {}),
    };
  }

  /** The DOM node behind an `[eN]` ref of the latest snapshot; stale or unknown refs are refused. */
  private lookupRef(state: ConversationBrowserState, ref: string, expectedRefsEpoch?: number): number {
    if (expectedRefsEpoch !== undefined && expectedRefsEpoch !== state.refsEpoch) {
      throw new BrowserDriverError("stale_ref", `Element reference "${ref}" is from an earlier page state. Call browser_snapshot to get fresh refs.`);
    }
    const backendNodeId = state.refs.get(ref);
    if (backendNodeId === undefined) {
      throw new BrowserDriverError("stale_ref", `Element reference "${ref}" is stale or unknown. Call browser_snapshot to get fresh refs.`);
    }
    return backendNodeId;
  }

  /** Center of a node's box in viewport CSS px. */
  private async nodeCenter(tab: TargetTabState, ref: string, backendNodeId: number, signal?: AbortSignal): Promise<{ x: number; y: number }> {
    const boxRes = await this.cdpSend("DOM.getBoxModel", { backendNodeId }, tab.sessionId, signal);
    const model = boxRes.model as { content?: number[]; border?: number[] } | undefined;
    const quad = model?.border ?? model?.content;
    if (!quad || quad.length < 8) {
      throw new BrowserDriverError("stale_ref", `Element "${ref}" is no longer visible. Call browser_snapshot to refresh.`);
    }
    return { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
  }

  private async resolveRefCenter(
    state: ConversationBrowserState,
    tab: TargetTabState,
    ref: string,
    signal?: AbortSignal,
    expectedRefsEpoch?: number,
  ): Promise<{ x: number; y: number; backendNodeId: number }> {
    const backendNodeId = this.lookupRef(state, ref, expectedRefsEpoch);
    // Pipelined: Chromium runs a session's DOM commands in order, so the box is read after the scroll.
    const [, center] = await Promise.all([
      this.cdpSend("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId, signal).catch(() => {}),
      this.nodeCenter(tab, ref, backendNodeId, signal),
    ]);
    return { ...center, backendNodeId };
  }

  private async runSerializedBotOp<T>(
    state: ConversationBrowserState,
    fence: BrowserFence,
    work: () => Promise<T>,
  ): Promise<T> {
    this.assertBotFence(state, fence);
    const task = state.opChain.then(async () => {
      // Re-check fence right before CDP dispatch so a takeover that arrived while queued wins!
      this.assertBotFence(state, fence);
      state.mode = "bot-active";
      try {
        return await work();
      } finally {
        if (state.mode === "bot-active") state.mode = "idle";
      }
    });
    state.inflightBotOps.add(task);
    const settled = task.then(() => {}, () => {});
    state.opChain = settled;
    void settled.finally(() => state.inflightBotOps.delete(task));
    return task;
  }

  observe(conversationId: string, options: {
    screenshot: boolean;
    fence: BrowserFence;
    profile?: BrowserProfileScope;
    redact?: boolean;
    signal?: AbortSignal;
  }): Promise<BrowserObservation> {
    const state = this.getOrCreateConvState(conversationId, options.profile ?? "conversation");
    return this.runSerializedBotOp(state, options.fence, async () => {
      const tab = await this.ensureActiveTab(state, options.signal);
      // A screenshot asked for right after a text-only capture (an action whose page text did not change, say)
      // needs only the pixels: the AX tree from moments ago still describes the page.
      const recent = state.lastCapture;
      const reuse = options.screenshot && !options.redact && recent !== undefined && this.now() - recent.at <= OBSERVATION_REUSE_MS
        ? recent
        : undefined;
      return this.captureObservation(state, tab, {
        screenshot: options.screenshot,
        redact: options.redact,
        signal: options.signal,
        ...(reuse ? { reuse } : {}),
      });
    });
  }

  act(conversationId: string, action: BrowserAction, fence: BrowserFence, options?: {
    profile?: BrowserProfileScope;
    signal?: AbortSignal;
  }): Promise<BrowserObservation> {
    const state = this.getOrCreateConvState(conversationId, options?.profile ?? "conversation");
    const signal = options?.signal;
    return this.runSerializedBotOp(state, fence, async () => {
      state.lastCapture = undefined;
      let tab = await this.ensureActiveTab(state, signal);
      switch (action.kind) {
        case "open": {
          const url = validateBrowserUrl(action.url);
          if (action.newTab) {
            tab = await this.openTab(state, url, signal);
          } else {
            let dclResolve!: () => void;
            const dclReady = new Promise<void>((resolve) => { dclResolve = resolve; });
            state.pendingDcl = { tabSessionId: tab.sessionId, resolve: dclResolve };
            try {
              const navRes = await this.cdpSend("Page.navigate", { url }, tab.sessionId, signal);
              tab.url = url;
              tab.origin = authoritativeOriginOf(url);
              // Wait briefly for DOMContentLoaded on real navigations so the immediate observation isn't empty.
              if (typeof navRes.loaderId === "string" && navRes.loaderId.length > 0 && state.pendingDcl) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const onAbort = () => dclResolve();
                signal?.addEventListener("abort", onAbort, { once: true });
                try {
                  await Promise.race([
                    dclReady,
                    new Promise<void>((resolve) => {
                      timer = setTimeout(resolve, BOT_OPEN_DCL_WAIT_MS);
                      timer.unref?.();
                    }),
                  ]);
                } finally {
                  clearTimeout(timer);
                  signal?.removeEventListener("abort", onAbort);
                }
              }
            } finally {
              if (state.pendingDcl?.resolve === dclResolve) state.pendingDcl = undefined;
            }
          }
          break;
        }
        case "click": {
          let x: number;
          let y: number;
          if (action.ref) {
            ({ x, y } = await this.resolveRefCenter(state, tab, action.ref, signal, fence.refsEpoch));
          } else if (typeof action.x === "number" && typeof action.y === "number") {
            x = Math.max(0, Math.min(BROWSER_VIEWPORT.width, action.x));
            y = Math.max(0, Math.min(BROWSER_VIEWPORT.height, action.y));
          } else {
            throw new BrowserDriverError("stale_ref", "Specify either a ref or x,y coordinates to click.");
          }
          const button = action.button ?? "left";
          const clicks = action.double ? 2 : 1;
          // Pipelined: Chromium queues a session's input events in the order they were sent.
          const events: Promise<unknown>[] = [this.cdpSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, tab.sessionId, signal)];
          for (let i = 1; i <= clicks; i++) {
            events.push(this.cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i }, tab.sessionId, signal));
            events.push(this.cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i }, tab.sessionId, signal));
          }
          await Promise.all(events);
          break;
        }
        case "type": {
          if (action.ref) {
            if (state.sensitiveRefs.has(action.ref)) {
              throw new BrowserDriverError(
                "sensitive_field",
                "Cannot type into a password, OTP, or payment field. Call request_human_takeover so a person can enter it directly.",
              );
            }
            const backendNodeId = this.lookupRef(state, action.ref, fence.refsEpoch);
            const [, focused] = await Promise.all([
              this.cdpSend("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId, signal).catch(() => {}),
              this.cdpSend("DOM.focus", { backendNodeId }, tab.sessionId, signal).then(() => true, () => false),
            ]);
            if (!focused) {
              // Not focusable from script (a custom widget, say): click it instead, which needs its position.
              const { x, y } = await this.nodeCenter(tab, action.ref, backendNodeId, signal);
              await Promise.all([
                this.cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, tab.sessionId, signal),
                this.cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, tab.sessionId, signal),
              ]);
            }
          }
          const sensitiveFieldError = () => new BrowserDriverError(
            "sensitive_field",
            "Cannot type into a password, OTP, or payment field. Call request_human_takeover so a person can enter it directly.",
          );
          if (await this.isSensitiveFieldFocused(tab, signal)) throw sensitiveFieldError();
          if (action.clear) {
            await Promise.all([
              this.dispatchKeyChord(tab.sessionId, "Control+a", signal),
              this.dispatchKeyChord(tab.sessionId, "Backspace", signal),
            ]);
            // The key events above run page handlers that could move focus; check again right before typing.
            if (action.text.length > 0 && await this.isSensitiveFieldFocused(tab, signal)) throw sensitiveFieldError();
          }
          if (action.text.length > 0) {
            await this.cdpSend("Input.insertText", { text: action.text }, tab.sessionId, signal);
          }
          if (action.submit) {
            await this.dispatchKeyChord(tab.sessionId, "Enter", signal);
          }
          break;
        }
        case "key": {
          const parsedKey = parseKeyChord(action.keys);
          // Block character-by-character typing into password/OTP/card inputs via browser_key.
          if (parsedKey.text && (await this.isSensitiveFieldFocused(tab, signal))) {
            throw new BrowserDriverError(
              "sensitive_field",
              "Cannot type characters into a password, OTP, or payment field. Call request_human_takeover so a person can enter it directly.",
            );
          }
          await this.dispatchKeyChord(tab.sessionId, action.keys, signal);
          break;
        }
        case "scroll": {
          if (action.ref) {
            const backendNodeId = this.lookupRef(state, action.ref, fence.refsEpoch);
            await this.cdpSend("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId, signal);
          } else {
            await this.cdpSend("Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: BROWSER_VIEWPORT.width / 2,
              y: BROWSER_VIEWPORT.height / 2,
              deltaX: action.dx ?? 0,
              deltaY: action.dy ?? 400,
            }, tab.sessionId, signal);
          }
          break;
        }
        case "wait": {
          const ms = Math.min(MAX_WAIT_MS, Math.max(0, action.ms ?? 1000));
          const waitAc = new AbortController();
          state.waitAbort = waitAc;
          const waitSig = signal ? AbortSignal.any([signal, waitAc.signal]) : waitAc.signal;
          const sleepOrWake = (delayMs: number) => new Promise<void>((resolve, reject) => {
            if (waitSig.aborted) { reject(waitSig.reason); return; }
            const timer = setTimeout(() => { waitSig.removeEventListener("abort", onAbort); resolve(); }, delayMs);
            const onAbort = () => { clearTimeout(timer); reject(waitSig.reason); };
            waitSig.addEventListener("abort", onAbort, { once: true });
          });
          try {
            if (action.text) {
              // The rendered text is cheap to poll; the accessibility tree (which also sees aria labels, field
              // values and frames) is read less often, so the guest's CPU goes to the page being waited for.
              const deadlineAt = this.now() + ms;
              const needle = action.text.toLowerCase();
              let lastAxAt: number | undefined;
              for (let poll = 0; this.now() < deadlineAt; poll++) {
                this.assertBotFence(state, fence);
                if (await this.pageTextIncludes(tab, needle, waitSig)) {
                  return await this.captureObservation(state, tab, { screenshot: false, signal: waitSig });
                }
                if (lastAxAt === undefined || this.now() - lastAxAt >= WAIT_TEXT_AX_FALLBACK_MS) {
                  lastAxAt = this.now();
                  const obs = await this.captureObservation(state, tab, { screenshot: false, signal: waitSig });
                  if (obs.text.toLowerCase().includes(needle)) return obs;
                }
                const remaining = deadlineAt - this.now();
                if (remaining <= 0) break;
                await sleepOrWake(Math.min(remaining, WAIT_TEXT_POLL_MS[Math.min(poll, WAIT_TEXT_POLL_MS.length - 1)]!));
              }
            } else if (ms > 0) {
              await sleepOrWake(ms);
            }
          } catch (error) {
            if (waitAc.signal.aborted && !signal?.aborted) {
              throw new BrowserDriverError("stale_fence", "A person has control of the browser; bot wait cancelled.");
            }
            throw error;
          } finally {
            if (state.waitAbort === waitAc) state.waitAbort = undefined;
          }
          break;
        }
        case "back": {
          const hist = await this.cdpSend("Page.getNavigationHistory", {}, tab.sessionId, signal);
          const currentIndex = Number(hist.currentIndex ?? 0);
          const entries = Array.isArray(hist.entries) ? (hist.entries as Array<{ id: number }>) : [];
          if (currentIndex > 0 && entries[currentIndex - 1]) {
            await this.cdpSend("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1]!.id }, tab.sessionId, signal);
          }
          break;
        }
        case "tabs": {
          if (typeof action.select === "number" && action.select >= 0 && action.select < state.tabs.length) {
            state.activeTabIndex = action.select;
            tab = state.tabs[state.activeTabIndex]!;
            await this.cdpSend("Target.activateTarget", { targetId: tab.targetId }, undefined, signal).catch(() => {});
          }
          break;
        }
      }
      // Re-check fence after action before observing (so a takeover preempting mid-action doesn't leak pixels).
      this.assertBotFence(state, fence);
      return this.captureObservation(state, tab, { screenshot: false, signal });
    });
  }

  /** Whether the page's rendered text contains `needle`; false when it cannot be read right now (mid-navigation). */
  private async pageTextIncludes(tab: TargetTabState, needle: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return await this.evaluateInGuardWorld(tab, pageTextIncludesScript(needle), signal) === true;
    } catch (error) {
      if (signal?.aborted) throw error;
      return false;
    }
  }

  /** Presses and releases a chord; both events are sent without waiting in between (input stays in order). */
  private async dispatchKeyChord(sessionId: string, chord: string, signal?: AbortSignal): Promise<void> {
    const parsed = parseKeyChord(chord);
    const down = this.cdpSend("Input.dispatchKeyEvent", {
      type: parsed.text ? "keyDown" : "rawKeyDown",
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
      modifiers: parsed.modifiers,
      ...(parsed.text ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
    }, sessionId, signal);
    const up = this.cdpSend("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
      modifiers: parsed.modifiers,
    }, sessionId, signal);
    await Promise.all([down, up]);
  }

  async info(conversationId: string, options?: { profile?: BrowserProfileScope; signal?: AbortSignal }): Promise<{
    url?: string;
    origin?: string;
    title?: string;
    targetId?: string;
    mode?: ScreenMode;
    epoch?: number;
  }> {
    const state = this.conversations.get(conversationId);
    if (!state) return {};
    if (state.tabs.length === 0) {
      return { mode: state.mode, epoch: state.epoch };
    }
    const tab = state.tabs[state.activeTabIndex] ?? state.tabs[0]!;
    let verified = false;
    if (this.pipe && !this.pipe.closed) {
      verified = await this.refreshTabMetadata(tab, options?.signal, false);
    }
    return {
      url: tab.url,
      ...(verified ? { origin: tab.origin } : {}),
      title: tab.title,
      targetId: tab.targetId,
      mode: state.mode,
      epoch: state.epoch,
    };
  }

  async control(conversationId: string, options: {
    action: "take" | "return";
    epoch: number;
    controllerSession?: string;
    userId?: string;
    profile?: BrowserProfileScope;
    expectedOrigin?: string;
    expectedTargetId?: string;
    force?: boolean;
    rollback?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    ok: true;
    epoch: number;
    url?: string;
    origin?: string;
    title?: string;
    targetId?: string;
    observation?: BrowserObservation;
  }> {
    if (this.disconnected) {
      throw new BrowserDriverError("lifecycle_fenced", "The browser is disconnecting.");
    }
    const state = this.getOrCreateConvState(conversationId, options.profile ?? "conversation");

    if (options.action === "take") {
      if (!options.controllerSession) {
        throw new BrowserDriverError("stale_fence", "Controller session is required for human takeover.");
      }
      if (state.claiming !== undefined) {
        throw new BrowserDriverError("control_conflict", "Another takeover claim is already in progress.");
      }
      if (state.mode === "returning-to-bot") {
        throw new BrowserDriverError("control_conflict", "Browser control is currently being handed back. Try again in a moment.");
      }
      // Reject stealing an active human takeover unless the caller is the active controller (re-consent / idempotent renew).
      if (state.mode === "human-control") {
        if (state.controllerSession !== options.controllerSession || state.controllerUserId !== options.userId) {
          throw new BrowserDriverError("control_conflict", "Another controller already has control of the browser.");
        }
        const tab = await this.ensureActiveTab(state, options.signal);
        await this.refreshTabMetadata(tab, options.signal, true);
        if (options.expectedOrigin !== undefined && tab.origin !== options.expectedOrigin) {
          throw new BrowserDriverError(
            "consent_invalidated",
            `The page navigated to a different origin (${tab.origin}) before takeover started. Review the new page and try again.`,
          );
        }
        if (options.expectedTargetId !== undefined && tab.targetId !== options.expectedTargetId) {
          throw new BrowserDriverError(
            "consent_invalidated",
            "The browser tab changed before takeover started. Review the active tab and try again.",
          );
        }
        state.consentOrigin = tab.origin;
        state.consentTargetId = tab.targetId;
        state.consentPendingOrigin = undefined;
        return {
          ok: true,
          epoch: state.epoch,
          url: tab.url,
          origin: tab.origin,
          title: tab.title,
          targetId: tab.targetId,
        };
      }

      // 1. Enter transactional `claiming` state: blocks new bot ops AND blocks human input until drain + origin verification complete!
      const nextEpoch = Math.max(state.epoch + 1, options.epoch);
      state.claiming = {
        controllerSession: options.controllerSession,
        ...(options.userId !== undefined ? { userId: options.userId } : {}),
        epoch: nextEpoch,
      };
      state.waitAbort?.abort();
      state.refs.clear();
      state.sensitiveRefs.clear();
      state.refsEpoch++;

      // Immediately revoke all non-controller screencast subscribers before draining.
      for (const sub of [...state.screencastListeners]) {
        const matches = sub.controllerSession === options.controllerSession
          && (!options.userId || sub.userId === options.userId);
        if (!matches) sub.close();
      }

      try {
        // 2. Drain already-dispatched bot input BEFORE committing human takeover, bounded by deadline and caller signal.
        if (state.inflightBotOps.size > 0) {
          const ops = [...state.inflightBotOps];
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
              clearTimeout(timer);
              options.signal?.removeEventListener("abort", onAbort);
            };
            const finish = (err?: unknown) => {
              if (settled) return;
              settled = true;
              cleanup();
              if (err !== undefined) reject(err);
              else resolve();
            };
            const onAbort = () => finish(options.signal?.reason instanceof Error ? options.signal.reason : new DOMException("Aborted", "AbortError"));
            const timer = setTimeout(() => finish(new BrowserDriverError("protocol", "Timed out waiting for in-flight bot action to finish.")), DRAIN_TIMEOUT_MS);
            timer.unref?.();
            if (options.signal?.aborted) {
              onAbort();
              return;
            }
            options.signal?.addEventListener("abort", onAbort, { once: true });
            void Promise.allSettled(ops).then(() => finish());
          });
        }

        // 3. Ensure active tab, drop any cached AX trees so human browsing pays zero accessibility overhead,
        // and read authoritative browser-reported origin/target (fail-closed).
        const tab = await this.ensureActiveTab(state, options.signal);
        await Promise.all(state.tabs.map((t) => this.cdpSend("Accessibility.disable", {}, t.sessionId, options.signal).catch(() => {})));
        await this.refreshTabMetadata(tab, options.signal, true);

        // 4. Verify consent binding against authoritative browser-reported origin/target.
        if (options.expectedOrigin !== undefined && tab.origin !== options.expectedOrigin) {
          throw new BrowserDriverError(
            "consent_invalidated",
            `The page navigated to a different origin (${tab.origin}) before takeover started. Review the new page and try again.`,
          );
        }
        if (options.expectedTargetId !== undefined && tab.targetId !== options.expectedTargetId) {
          throw new BrowserDriverError(
            "consent_invalidated",
            "The browser tab changed before takeover started. Review the active tab and try again.",
          );
        }

        // 5. Commit human-control atomically with persisted consent origin/target.
        state.claiming = undefined;
        state.mode = "human-control";
        state.epoch = nextEpoch;
        state.controllerSession = options.controllerSession;
        state.controllerUserId = options.userId;
        state.consentOrigin = tab.origin;
        state.consentTargetId = tab.targetId;
        state.consentPendingOrigin = undefined;

        return {
          ok: true,
          epoch: state.epoch,
          url: tab.url,
          origin: tab.origin,
          title: tab.title,
          targetId: tab.targetId,
        };
      } catch (error) {
        if (state.claiming?.controllerSession === options.controllerSession && state.claiming?.epoch === nextEpoch) {
          state.claiming = undefined;
        }
        state.epoch = Math.max(state.epoch, nextEpoch) + 1;
        throw error;
      }
    }

    // action === "return"
    if (state.mode !== "human-control") {
      throw new BrowserDriverError("stale_fence", "Human takeover is not active for this browser session.");
    }
    if (options.force) {
      // Orphan reconciliation (no hub owns this takeover any more) skips the controller identity check but is
      // still compare-and-set on the epoch, so a stale reconcile can never end a newer takeover.
      if (options.epoch !== state.epoch) {
        throw new BrowserDriverError("stale_fence", "Stale browser control epoch.");
      }
    } else {
      // A rollback of an aborted claim must name exactly the epoch that claim committed: `>=` would let a
      // delayed rollback end a newer takeover the same controller started afterwards.
      if (options.epoch !== state.epoch) {
        throw new BrowserDriverError("stale_fence", "Stale browser control epoch.");
      }
      if (!state.controllerSession || options.controllerSession !== state.controllerSession) {
        throw new BrowserDriverError("stale_fence", "Controller session does not match the active takeover.");
      }
      if (state.controllerUserId && options.userId !== state.controllerUserId) {
        throw new BrowserDriverError("stale_fence", "Only the current controller can return browser control.");
      }
    }

    // Immediately fence out further human input before any await, then drain in-flight human input batches!
    state.mode = "returning-to-bot";
    if (state.pendingNav) {
      const nav = state.pendingNav;
      state.pendingNav = undefined;
      nav.cleanup();
      nav.reject(new BrowserDriverError("stale_fence", "Control is being returned to the bot."));
    }
    for (const sub of [...state.screencastListeners]) {
      if (!subscriberMatches(sub, state.controllerSession, state.controllerUserId)) sub.close();
    }
    if (state.inflightHumanInputs.size > 0) {
      await Promise.allSettled([...state.inflightHumanInputs]);
    }

    const tab = state.tabs[state.activeTabIndex];
    if (tab && this.pipe && !this.pipe.closed) {
      await this.releaseHeldInputs(state, tab);
    }
    state.refs.clear();
    state.sensitiveRefs.clear();
    let observation: BrowserObservation | undefined;
    if (tab && this.pipe && !this.pipe.closed) {
      observation = await this.captureObservation(state, tab, {
        screenshot: true,
        redact: true,
        signal: options.signal,
      }).catch(() => undefined);
    }
    if (tab) {
      // Fields the person filled in (OTP, card) may still be on screen: keep masking the bot's next screenshots.
      state.postHandbackMask = {
        until: this.now() + POST_HANDBACK_MASK_MS,
        targetId: tab.targetId,
        origin: tab.origin,
        shotsLeft: POST_HANDBACK_MASK_SHOTS,
      };
    }
    state.mode = "idle";
    state.controllerSession = undefined;
    state.controllerUserId = undefined;
    state.consentOrigin = undefined;
    state.consentTargetId = undefined;
    state.consentPendingOrigin = undefined;
    state.epoch = Math.max(state.epoch + 1, options.epoch + 1);
    return {
      ok: true,
      epoch: state.epoch,
      url: observation?.url ?? sanitizePageUrl(tab?.url),
      origin: observation?.origin ?? tab?.origin,
      title: observation?.title ?? (tab ? scrubRedactedText(tab.title) : undefined),
      targetId: tab?.targetId,
      ...(observation ? { observation } : {}),
    };
  }

  private async releaseHeldInputs(state: ConversationBrowserState, tab: TargetTabState): Promise<void> {
    state.lastClick = undefined;
    const buttons = [...state.heldButtons];
    state.heldButtons.clear();
    const mapBtn = (b: 0 | 1 | 2) => (b === 1 ? "middle" : b === 2 ? "right" : "left");
    for (const b of buttons) {
      await this.cdpSend("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: 0, y: 0, button: mapBtn(b), buttons: 0, clickCount: 1,
      }, tab.sessionId).catch(() => {});
    }
    const keys = [...state.heldKeys];
    state.heldKeys.clear();
    for (const code of keys) {
      const known = KEY_DEFS[code];
      await this.cdpSend("Input.dispatchKeyEvent", {
        type: "keyUp",
        code,
        key: known?.key ?? code,
        ...(known ? { windowsVirtualKeyCode: known.keyCode, nativeVirtualKeyCode: known.keyCode } : {}),
      }, tab.sessionId).catch(() => {});
    }
  }

  async input(conversationId: string, options: {
    fence: BrowserFence;
    events: BrowserInputEvent[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; epoch: number }> {
    const state = this.conversations.get(conversationId);
    if (!state) throw new BrowserDriverError("stale_fence", "No active browser session for this conversation.");
    // Keystrokes are what a cross-origin redirect would steal: re-read the committed origin from the browser
    // before and after every batch that types, instead of relying only on navigation events having arrived.
    const types = options.events.some((ev) => ev.t === "key" || ev.t === "text");
    const pointerOnly = !types && options.events.every((ev) => ev.t === "move" || ev.t === "down" || ev.t === "up" || ev.t === "wheel");
    const fenceOpts = pointerOnly ? { allowVerifiedCrossOriginPointer: true } : undefined;
    this.assertHumanFence(state, options.fence, fenceOpts);
    const mapBtn = (b: 0 | 1 | 2) => (b === 1 ? "middle" : b === 2 ? "right" : "left");

    const run = state.humanInputChain.catch(() => {}).then(async () => {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error("Aborted");
      }
      this.assertHumanFence(state, options.fence, fenceOpts);
      const tab = state.tabs[state.activeTabIndex];
      if (!tab) throw new BrowserDriverError("not_running", "No active browser tab.");
      const verifyOrigin = async () => {
        // Only the committed origin matters here; the title is refreshed by observations and info().
        await this.refreshTabMetadata(tab, options.signal, true, false);
        this.assertHumanFence(state, options.fence);
      };
      if (types) await verifyOrigin();
      // Pipeline contiguous pointer/wheel events on the single FIFO CDP pipe instead of awaiting each round-trip.
      const inputTimeout = {
        timeoutMs: this.humanInputTimeoutMs,
        timeoutCode: "input_timeout" as const,
        timeoutMessage: "The page was busy and didn't accept that input. Try again.",
      };
      const pendingPointer: Promise<unknown>[] = [];
      const flushPointer = async () => {
        if (pendingPointer.length === 0) return;
        const batch = pendingPointer.splice(0);
        await Promise.all(batch);
      };
      for (const ev of options.events) {
        const isPointerEv = ev.t === "move" || ev.t === "down" || ev.t === "up" || ev.t === "wheel";
        this.assertHumanFence(state, options.fence, isPointerEv ? { allowVerifiedCrossOriginPointer: true } : undefined);
        if (ev.t === "move") {
          pendingPointer.push(this.cdpSend("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: Math.round(ev.x * BROWSER_VIEWPORT.width),
            y: Math.round(ev.y * BROWSER_VIEWPORT.height),
            buttons: buttonsBitmask(state.heldButtons),
          }, tab.sessionId, options.signal, inputTimeout));
        } else if (ev.t === "down" || ev.t === "up") {
          const x = Math.round(ev.x * BROWSER_VIEWPORT.width);
          const y = Math.round(ev.y * BROWSER_VIEWPORT.height);
          let clickCount = 1;
          if (ev.t === "down") {
            const now = this.now();
            const prev = state.lastClick;
            if (prev && prev.b === ev.b && now - prev.at <= MULTI_CLICK_MS && Math.hypot(x - prev.x, y - prev.y) <= MULTI_CLICK_PX) {
              clickCount = Math.min(3, prev.count + 1);
            }
            state.lastClick = { b: ev.b, x, y, at: now, count: clickCount };
            state.heldButtons.add(ev.b);
          } else {
            clickCount = state.lastClick?.b === ev.b ? state.lastClick.count : 1;
            state.heldButtons.delete(ev.b);
          }
          pendingPointer.push(this.cdpSend("Input.dispatchMouseEvent", {
            type: ev.t === "down" ? "mousePressed" : "mouseReleased",
            x,
            y,
            button: mapBtn(ev.b),
            buttons: buttonsBitmask(state.heldButtons),
            clickCount,
          }, tab.sessionId, options.signal, inputTimeout));
        } else if (ev.t === "wheel") {
          pendingPointer.push(this.cdpSend("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: Math.round(ev.x * BROWSER_VIEWPORT.width),
            y: Math.round(ev.y * BROWSER_VIEWPORT.height),
            deltaX: clampWheelDelta(ev.dx),
            deltaY: clampWheelDelta(ev.dy),
          }, tab.sessionId, options.signal, inputTimeout));
        } else if (ev.t === "key") {
          await flushPointer();
          if (ev.down) state.heldKeys.add(ev.code);
          else state.heldKeys.delete(ev.code);
          await this.cdpSend("Input.dispatchKeyEvent", resolveHumanKeyEvent(ev), tab.sessionId, options.signal, inputTimeout);
        } else if (ev.t === "text") {
          await flushPointer();
          await this.cdpSend("Input.insertText", { text: ev.s }, tab.sessionId, options.signal, inputTimeout);
        } else if (ev.t === "nav") {
          await flushPointer();
          const runNav = async (
            sendNav: () => Promise<Record<string, unknown>>,
            prePendingOrigin?: string,
          ) => {
            await this.releaseHeldInputs(state, tab);
            // Re-check takeover fence right before dispatching CDP navigation (catches races during history read or input release).
            this.assertHumanFence(state, options.fence);
            const prevPendingOrigin = state.consentPendingOrigin;
            if (prePendingOrigin !== undefined) {
              state.consentPendingOrigin = prePendingOrigin;
            }
            let navResolve!: () => void;
            let navReject!: (err: Error) => void;
            const navPromise = new Promise<void>((resolve, reject) => {
              navResolve = resolve;
              navReject = reject;
            });
            // Attach a no-op handler immediately so an early abort/disconnect/timeout before `await navPromise` cannot become an unhandledRejection.
            navPromise.catch(() => {});
            const onAbort = () => {
              if (state.pendingNav?.tabSessionId === tab.sessionId) {
                const nav = state.pendingNav;
                state.pendingNav = undefined;
                nav.cleanup();
                nav.reject(options.signal?.reason instanceof Error ? options.signal.reason : new DOMException("Aborted", "AbortError"));
              }
            };
            const timer = setTimeout(() => {
              if (state.pendingNav?.tabSessionId === tab.sessionId) {
                const nav = state.pendingNav;
                state.pendingNav = undefined;
                nav.cleanup();
                if (state.consentOrigin !== undefined && state.consentPendingOrigin === undefined) {
                  state.consentPendingOrigin = "pending-navigation";
                }
                nav.reject(
                  new BrowserDriverError(
                    "consent_invalidated",
                    "The page navigation did not finish in time. Confirm the current page before continuing.",
                  ),
                );
              }
            }, this.navCommitTimeoutMs);
            timer.unref?.();
            const cleanup = () => {
              clearTimeout(timer);
              options.signal?.removeEventListener("abort", onAbort);
            };
            const waiter: PendingNavigationWaiter = {
              tabSessionId: tab.sessionId,
              started: false,
              resolve: navResolve,
              reject: navReject,
              cleanup,
            };
            state.pendingNav = waiter;
            options.signal?.addEventListener("abort", onAbort, { once: true });
            let navSent = false;
            try {
              await sendNav();
              navSent = true;
              await navPromise;
            } catch (err) {
              if (state.pendingNav === waiter) {
                state.pendingNav = undefined;
                waiter.cleanup();
              }
              if (!navSent && prePendingOrigin !== undefined && prevPendingOrigin === undefined) {
                state.consentPendingOrigin = undefined;
              }
              throw err;
            }
            try {
              await this.refreshTabMetadata(tab, options.signal, true);
            } catch (err) {
              // Fail closed: keep subsequent pointer/keyboard batches blocked until the controller re-confirms the destination origin.
              if (state.consentOrigin !== undefined && state.consentPendingOrigin === undefined) {
                state.consentPendingOrigin = "unverified-origin";
              }
              throw err;
            }
            if (state.consentOrigin !== undefined && tab.origin !== state.consentOrigin) {
              state.consentPendingOrigin = tab.origin;
            }
            this.assertHumanFence(state, options.fence);
          };

          if (ev.action === "reload") {
            await runNav(() => this.cdpSend("Page.reload", {}, tab.sessionId, options.signal));
          } else {
            const hist = await this.cdpSend("Page.getNavigationHistory", {}, tab.sessionId, options.signal);
            const currentIndex = hist.currentIndex;
            const entries = hist.entries;
            if (typeof currentIndex !== "number" || !Number.isInteger(currentIndex) || !Array.isArray(entries)) {
              throw new BrowserDriverError("protocol", "The browser returned an invalid navigation history.");
            }
            const targetIdx = ev.action === "back" ? currentIndex - 1 : currentIndex + 1;
            if (targetIdx >= 0 && targetIdx < entries.length) {
              const targetEntry = entries[targetIdx] as { id?: unknown; url?: unknown } | undefined;
              if (!targetEntry || typeof targetEntry.id !== "number" || !Number.isInteger(targetEntry.id) || typeof targetEntry.url !== "string") {
                throw new BrowserDriverError("protocol", "The selected history entry is invalid.");
              }
              const validUrl = validateBrowserUrl(targetEntry.url);
              const targetOrigin = authoritativeOriginOf(validUrl);
              const prePending = state.consentOrigin !== undefined && targetOrigin !== state.consentOrigin
                ? targetOrigin
                : undefined;
              await runNav(
                () => this.cdpSend("Page.navigateToHistoryEntry", { entryId: targetEntry.id }, tab.sessionId, options.signal),
                prePending,
              );
            }
          }
        }
      }
      await flushPointer();
      if (types) await verifyOrigin();
      return { ok: true as const, epoch: state.epoch };
    });
    state.humanInputChain = run.then(() => {}, () => {});
    state.inflightHumanInputs.add(run);
    try {
      return await run;
    } finally {
      state.inflightHumanInputs.delete(run);
    }
  }

  async frames(conversationId: string, options: {
    profile?: BrowserProfileScope;
    fence?: BrowserFence;
    signal: AbortSignal;
  }): Promise<ReadableStream<ScreenFrame>> {
    if (this.disconnected) {
      throw new BrowserDriverError("not_running", "The browser is disconnecting.");
    }
    const state = this.getOrCreateConvState(conversationId, options.profile ?? "conversation");

    // Enforce controller-only access at the driver boundary during claim, human takeover, or handback.
    const assertFrameAccess = () => {
      if (state.claiming !== undefined || state.mode === "returning-to-bot") {
        throw new BrowserDriverError("private_takeover", "Browser control is transitioning.");
      }
      if (state.mode === "human-control") {
        const f = options.fence;
        const ok = f?.actor === "human"
          && f.epoch === state.epoch
          && Boolean(state.controllerSession)
          && f.controllerSession === state.controllerSession
          && (!state.controllerUserId || f.userId === state.controllerUserId);
        if (!ok) {
          throw new BrowserDriverError("private_takeover", "Another participant is using the browser privately.");
        }
      }
    };
    assertFrameAccess();

    const tab = await this.ensureActiveTab(state, options.signal);
    // Re-check after awaiting tab creation in case takeover started while connecting.
    assertFrameAccess();

    let sub: ScreencastSubscriber | undefined;
    let pending: ScreenFrame | undefined;
    let wake: (() => void) | undefined;
    let closed = false;
    let received = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const stopIfEmpty = async () => {
      if (state.screencastListeners.size === 0 && state.screencastRunning && !this.closed && this.pipe && !this.pipe.closed) {
        state.screencastRunning = false;
        await this.cdpSend("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
      }
    };
    const closeSub = () => {
      if (closed) return;
      closed = true;
      clearTimeout(fallbackTimer);
      // Immediately drop any queued frame so a revoked subscriber never reads stale takeover pixels.
      pending = undefined;
      if (sub) state.screencastListeners.delete(sub);
      options.signal.removeEventListener("abort", closeSub);
      wake?.();
      wake = undefined;
      void stopIfEmpty();
    };

    // Pull-based single-slot latest-frame-wins queue: slow runner consumers drop older frames without accumulating JPEGs.
    const stream = new ReadableStream<ScreenFrame>({
      start: async () => {
        sub = {
          send: (frame) => {
            if (closed) return;
            received = true;
            pending = frame;
            wake?.();
            wake = undefined;
          },
          close: closeSub,
          ...(options.fence?.controllerSession !== undefined ? { controllerSession: options.fence.controllerSession } : {}),
          ...(options.fence?.userId !== undefined ? { userId: options.fence.userId } : {}),
        };
        state.screencastListeners.add(sub);
        if (options.signal.aborted) {
          closeSub();
          return;
        }
        options.signal.addEventListener("abort", closeSub, { once: true });
        if (!state.screencastRunning) {
          state.screencastRunning = true;
          try {
            await this.cdpSend("Page.startScreencast", {
              format: "jpeg",
              quality: SCREENCAST_QUALITY,
              maxWidth: SCREENCAST_MAX_WIDTH,
              maxHeight: SCREENCAST_MAX_HEIGHT,
              everyNthFrame: 1,
            }, tab.sessionId, options.signal);
          } catch (error) {
            state.screencastRunning = false;
            // A stream that silently never delivers leaves viewers on a blank screen: fail it so the caller knows.
            closeSub();
            throw error;
          }
        }
        if (closed) return;
        const subscriber = sub;
        fallbackTimer = setTimeout(() => {
          fallbackTimer = undefined;
          if (closed || received) return;
          void this.captureFirstFrame(state, tab, subscriber, () => closed || received);
        }, this.firstFrameFallbackMs);
        fallbackTimer.unref?.();
      },
      async pull(controller) {
        for (;;) {
          if (closed) {
            try { controller.close(); } catch { /* ignore */ }
            return;
          }
          if (pending) {
            const frame = pending;
            pending = undefined;
            controller.enqueue(frame);
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
      cancel: () => {
        closeSub();
      },
    });
    return stream;
  }

  /**
   * Gives a new screencast subscriber a first frame when Chromium sent none: it only sends screencast frames
   * when the page repaints, so a static page (a fresh about:blank tab) would leave the viewer blank.
   * Applies the same privacy rules as screencast frames and drops the capture if control changed meanwhile.
   */
  private async captureFirstFrame(
    state: ConversationBrowserState,
    tab: TargetTabState,
    sub: ScreencastSubscriber,
    superseded: () => boolean,
  ): Promise<void> {
    const deliverable = () => !superseded()
      && !this.closed
      && !this.disconnected
      && state.mode !== "returning-to-bot"
      && state.tabs[state.activeTabIndex] === tab
      && state.screencastListeners.has(sub)
      && !this.privateFrom(state, sub);
    if (!deliverable()) return;
    const before = { epoch: state.epoch, mode: state.mode, claiming: state.claiming };
    let shot: Record<string, unknown>;
    try {
      shot = await this.cdpSend("Page.captureScreenshot", { format: "jpeg", quality: 55 }, tab.sessionId);
    } catch {
      // Best effort: the screencast still delivers once the page paints.
      return;
    }
    if (state.epoch !== before.epoch || state.mode !== before.mode || state.claiming !== before.claiming || !deliverable()) return;
    if (typeof shot.data !== "string" || !shot.data) return;
    const jpeg = Buffer.from(shot.data, "base64");
    sub.send({
      seq: ++state.screencastSeq,
      w: BROWSER_VIEWPORT.width,
      h: BROWSER_VIEWPORT.height,
      ts: this.now(),
      mode: state.mode,
      url: tab.url,
      origin: tab.origin,
      title: tab.title,
      targetId: tab.targetId,
      jpeg: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
    });
  }

  /** True when the conversation's frames are private to a controller this subscriber is not. */
  private privateFrom(state: ConversationBrowserState, sub: ScreencastSubscriber): boolean {
    const privateTo = state.claiming
      ? { session: state.claiming.controllerSession, userId: state.claiming.userId }
      : state.mode === "human-control"
        ? { session: state.controllerSession, userId: state.controllerUserId }
        : undefined;
    return privateTo !== undefined && !subscriberMatches(sub, privateTo.session, privateTo.userId);
  }

  async fenceLifecycle(reason: "snapshot" | "restore" | "disconnect" | "suspend"): Promise<(() => void) | void> {
    if (reason === "snapshot") {
      // Live snapshots hold the bot fence across sync() without bumping human takeover epoch or dropping human keystrokes.
      this.snapshotFenceCount++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.snapshotFenceCount = Math.max(0, this.snapshotFenceCount - 1);
      };
      try {
        const pendingStartup: Promise<unknown>[] = [];
        if (this.prewarming) pendingStartup.push(this.prewarming);
        if (this.opening) pendingStartup.push(this.opening.promise);
        if (pendingStartup.length > 0) {
          await Promise.allSettled(pendingStartup);
        }
        for (const state of this.conversations.values()) {
          if (state.inflightBotOps.size > 0) {
            await Promise.allSettled([...state.inflightBotOps]);
          }
        }
      } catch (error) {
        release();
        throw error;
      }
      return release;
    }

    this.disconnected = true;
    const drainStartup = async () => {
      while (this.prewarming || this.opening) {
        const pendingStartup: Promise<unknown>[] = [];
        if (this.prewarming) pendingStartup.push(this.prewarming);
        if (this.opening) pendingStartup.push(this.opening.promise);
        await Promise.allSettled(pendingStartup);
      }
    };
    if (reason === "suspend") {
      // Wait for any in-flight prewarm/open (and its abort cleanup) before suspending so saveMemory
      // cannot race with an openPipe() or its cdp.close().
      await drainStartup();
    }
    for (const state of this.conversations.values()) {
      state.claiming = undefined;
      state.waitAbort?.abort();
      state.waitAbort = undefined;
      if (state.pendingNav) {
        const nav = state.pendingNav;
        state.pendingNav = undefined;
        nav.cleanup();
        nav.reject(new BrowserDriverError("lifecycle_fenced", "The browser is disconnecting."));
      }
      state.epoch++;
      if (state.inflightBotOps.size > 0) {
        await Promise.allSettled([...state.inflightBotOps]);
      }
      if (state.inflightHumanInputs.size > 0) {
        await Promise.allSettled([...state.inflightHumanInputs]);
      }
      const tab = state.tabs[state.activeTabIndex];
      if (tab && this.pipe && !this.pipe.closed) {
        await this.releaseHeldInputs(state, tab);
        if (state.screencastRunning) {
          state.screencastRunning = false;
          await this.cdpSend("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
        }
      }
      for (const sub of [...state.screencastListeners]) sub.close();
      state.screencastListeners.clear();
      state.mode = "idle";
      state.controllerSession = undefined;
      state.controllerUserId = undefined;
      state.consentOrigin = undefined;
      state.consentTargetId = undefined;
      state.consentPendingOrigin = undefined;
      state.refs.clear();
      state.sensitiveRefs.clear();
      state.refsEpoch++;
    }
    if (reason === "suspend") {
      await drainStartup();
      await this.detachForSuspend();
      return;
    }
    await this.close();
  }

  /**
   * Disposes all conversation tabs and ephemeral BrowserContexts, then detaches from the CDP pipe
   * without killing the guest Chromium process so it can survive a VM memory save and reattach on resume.
   * If disposal times out or fails, closes the browser so a dirty instance is never reused.
   */
  private async detachForSuspend(): Promise<void> {
    let dirty = false;
    if (this.pipe && !this.pipe.closed && !this.closed) {
      const disposals = Promise.all([...this.conversations.values()].map((conv) => this.disposeConversation(conv, true)))
        .then(() => true as const, () => false as const);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        disposals,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.disposeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!finished) dirty = true;
    }
    const pipe = this.pipe;
    this.closed = true;
    this.handlePipeClosed(dirty ? "suspend_dispose_timeout" : "suspended");
    if (dirty && pipe && !pipe.closed) {
      await pipe.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    if (this.pipe && !this.pipe.closed && !this.closed) {
      // Best effort: dispose every conversation's BrowserContext so nothing outlives the driver if Chromium does.
      const disposals = Promise.all([...this.conversations.values()].map((conv) => this.disposeConversation(conv)));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        disposals,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.disposeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    this.closed = true;
    const pipe = this.pipe;
    this.handlePipeClosed("closed");
    if (pipe && !pipe.closed) {
      await pipe.close().catch(() => {});
    }
  }
}
