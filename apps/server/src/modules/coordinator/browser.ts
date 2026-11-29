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
import type { CdpPipe, GuestBrowser } from "./provider.ts";
import { scrubSecrets } from "./unkernel.ts";

export const BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_CDP_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_AX_TEXT_CHARS = 6_000;
const MAX_UNACKED_SCREENCAST = 2;
const CDP_CALL_TIMEOUT_MS = 30_000;
const DRAIN_TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 10_000;
const MIN_BROWSER_MEMORY_MIB = 768;
const MAX_TABS_PER_CONVERSATION = 16;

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
  url: string;
  origin: string;
  title: string;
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
  /** Currently pressed mouse buttons / keyboard codes during human control (released on handback). */
  heldButtons: Set<0 | 1 | 2>;
  heldKeys: Set<string>;
  /** Active screencast subscribers for this conversation. */
  screencastListeners: Set<ScreencastSubscriber>;
  screencastRunning: boolean;
  screencastSeq: number;
  unackedFrames: number;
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

const SENSITIVE_FIELD_RE = /\b(pass(word|code|phrase)|otp|one[- ]?time|2fa|mfa|verification\s*code|security\s*code|pin|cvv|cvc|card\s*(number|num|no)|credit\s*card|debit\s*card|expir(y|ation)|ssn|social\s*security|secret\s*key|api\s*key|token)\b/i;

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

/** Scrubs secrets, Luhn-valid payment card numbers, and OTP-like digit runs from redacted handback text. */
export function scrubRedactedText(text: string): string {
  let out = scrubSecrets(text);
  // Mask 13-19 digit sequences that pass Luhn (credit/debit cards).
  out = out.replace(/(?:\d[ -]?){13,19}/g, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhnPasses(digits) ? "[REDACTED_CARD]" : match;
  });
  // Mask standalone 4-8 digit numeric runs (OTP / verification / PIN codes) on redacted handback.
  out = out.replace(/(?<![A-Za-z0-9_/.:-])\d{4,8}(?![A-Za-z0-9_/.:-])/g, "[REDACTED_CODE]");
  return out;
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio",
  "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
  "slider", "spinbutton", "listbox", "treeitem",
]);

const STRUCTURAL_ROLES = new Set([
  "heading", "img", "status", "alert", "dialog", "banner", "main", "navigation",
  "form", "table", "row", "cell", "columnheader", "StaticText",
]);

interface RawAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  description?: { value?: string };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

/**
 * Formats Chromium's `Accessibility.getFullAXTree` response into a concise,
 * prompt-safe text representation with `[eN]` refs for interactive elements.
 * Protected/password/OTP/card field values are strictly omitted; when `redactValues`
 * is true (handback captures), ALL field values are suppressed.
 */
export function formatAxTree(
  nodes: RawAxNode[],
  maxChars = MAX_AX_TEXT_CHARS,
  options: { redactValues?: boolean } = {},
): { text: string; refs: Map<string, number>; sensitiveRefs: Set<string> } {
  const refs = new Map<string, number>();
  const sensitiveRefs = new Set<string>();
  const lines: string[] = [];
  let refCounter = 0;
  let totalChars = 0;

  for (const node of nodes) {
    if (node.ignored) continue;
    const role = String(node.role?.value ?? "").trim();
    if (!role) continue;
    const interactive = INTERACTIVE_ROLES.has(role);
    const structural = STRUCTURAL_ROLES.has(role);
    if (!interactive && !structural) continue;

    const props = new Map<string, unknown>();
    for (const prop of node.properties ?? []) {
      if (prop.name) props.set(prop.name, prop.value?.value);
    }
    const name = String(node.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    const autocomplete = String(props.get("autocomplete") ?? "");
    const isProtected = props.get("protected") === true
      || props.get("invalid") === "password"
      || /password|one-time-code|^cc-/i.test(autocomplete);
    const isSensitive = isProtected || (interactive && SENSITIVE_FIELD_RE.test(normalizeFieldMeta(name)));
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
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  return { text: lines.join("\n"), refs, sensitiveRefs };
}

/**
 * Script injected via `Runtime.evaluate` (in isolated worlds across all frames) right before a handback
 * screenshot to blur focused credential fields and cover password/OTP/card inputs (including open Shadow DOM).
 */
export const REDACTION_APPLY_SCRIPT = `(() => {
  const sel = 'input[type="password"], input[autocomplete~="one-time-code"], input[autocomplete^="cc-"], input[autocomplete="current-password"], input[autocomplete="new-password"]';
  const hintRe = /\\b(pass(word|code|phrase)|otp|one[- ]?time|2fa|mfa|verification\\s*code|security\\s*code|pin|cvv|cvc|card\\s*(num|no|number)|credit\\s*card|debit\\s*card|expir(y|ation)|ssn|social\\s*security|secret\\s*key|api\\s*key|token)\\b/i;
  const norm = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  const isSensitive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.matches && el.matches(sel)) return true;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const labelText = el.labels ? Array.from(el.labels).map(l => l.textContent || '').join(' ') : '';
      const meta = norm([el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('autocomplete'), labelText].filter(Boolean).join(' '));
      if (hintRe.test(meta)) return true;
    }
    return false;
  };
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  if (active && isSensitive(active) && typeof active.blur === 'function') active.blur();
  document.querySelectorAll('[data-botyard-redact="1"]').forEach(el => el.remove());
  let count = 0;
  const walk = (root) => {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('input, textarea, *').forEach(el => {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!isSensitive(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const mask = document.createElement('div');
      mask.setAttribute('data-botyard-redact', '1');
      mask.style.cssText = 'position:fixed;z-index:2147483647;background:#111;color:#fff;font:12px monospace;display:flex;align-items:center;justify-content:center;pointer-events:none;'
        + 'left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;';
      mask.textContent = '[REDACTED]';
      document.documentElement.appendChild(mask);
      count++;
    });
  };
  walk(document);
  return count;
})()`;

export const REDACTION_CLEAR_SCRIPT = `(() => {
  document.querySelectorAll('[data-botyard-redact="1"]').forEach(el => el.remove());
})()`;

/**
 * Checks whether the currently focused element (descending into open Shadow DOM and same-origin iframes)
 * is a password/OTP/card input. Cross-origin iframes fail closed (return true) so bots cannot type into
 * payment/auth iframes such as Stripe or Adyen.
 */
const SENSITIVE_ACTIVE_ELEMENT_SCRIPT = `(() => {
  const sel = 'input[type="password"], input[autocomplete~="one-time-code"], input[autocomplete^="cc-"], input[autocomplete="current-password"], input[autocomplete="new-password"]';
  const hintRe = /\\b(pass(word|code|phrase)|otp|one[- ]?time|2fa|mfa|verification\\s*code|security\\s*code|pin|cvv|cvc|card\\s*(num|no|number)|credit\\s*card|debit\\s*card|expir(y|ation)|ssn|social\\s*security|secret\\s*key|api\\s*key|token)\\b/i;
  const norm = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  let el = document.activeElement;
  for (let depth = 0; depth < 8 && el; depth++) {
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      try {
        const inner = el.contentDocument && el.contentDocument.activeElement;
        if (!inner) return true;
        el = inner;
        continue;
      } catch {
        return true;
      }
    }
    break;
  }
  if (!el || el.nodeType !== 1) return false;
  if (el.matches && el.matches(sel)) return true;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    const labelText = el.labels ? Array.from(el.labels).map(l => l.textContent || '').join(' ') : '';
    const meta = norm([el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('autocomplete'), labelText].filter(Boolean).join(' '));
    if (hintRe.test(meta)) return true;
  }
  return false;
})()`;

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

export interface BrowserDriverOptions {
  openPipe: (userDataDir: string, signal?: AbortSignal) => Promise<CdpPipe>;
  memoryMiB?: number;
  computerId?: string;
  profileDir?: string;
  isolationHook?: BrowserIsolationHook;
  now?: () => number;
}

export class BrowserDriver implements GuestBrowser {
  private readonly openPipe: BrowserDriverOptions["openPipe"];
  private readonly memoryMiB: number | undefined;
  private readonly computerId: string | undefined;
  private readonly profileDir: string;
  private readonly isolationHook: BrowserIsolationHook | undefined;
  private readonly now: () => number;

  private pipe?: CdpPipe;
  private opening?: Promise<CdpPipe>;
  private unsubData?: () => void;
  private unsubClose?: () => void;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly conversations = new Map<string, ConversationBrowserState>();
  private readonly sessionToConv = new Map<string, ConversationBrowserState>();
  private snapshotFenceCount = 0;
  private disconnected = false;
  private closed = false;

  constructor(options: BrowserDriverOptions) {
    this.openPipe = options.openPipe;
    this.memoryMiB = options.memoryMiB;
    this.computerId = options.computerId;
    this.profileDir = options.profileDir ?? "/tmp/botyard-chromium";
    this.isolationHook = options.isolationHook;
    this.now = options.now ?? (() => Date.now());
  }

  private async ensurePipe(profile: BrowserProfileScope, signal?: AbortSignal): Promise<CdpPipe> {
    if (this.closed) throw new BrowserDriverError("not_running", "The browser has been closed.");
    if (this.memoryMiB !== undefined && this.memoryMiB < MIN_BROWSER_MEMORY_MIB) {
      throw new BrowserDriverError(
        "insufficient_memory",
        `This computer has ${this.memoryMiB} MiB of memory. Browser automation needs at least ${MIN_BROWSER_MEMORY_MIB} MiB (1024 MiB recommended).`,
      );
    }
    if (this.pipe && !this.pipe.closed) return this.pipe;
    if (!this.opening) {
      this.opening = (async () => {
        const baseDir = profile === "bot" ? "/data/browser/profile" : this.profileDir;
        const prepared = this.isolationHook?.prepareLaunch
          ? await this.isolationHook.prepareLaunch({ computerId: this.computerId, profile, userDataDir: baseDir })
          : { userDataDir: baseDir };
        const pipe = await this.openPipe(prepared.userDataDir, signal);
        this.pipe = pipe;
        this.rxBuffer = Buffer.alloc(0);
        this.unsubData = pipe.onData((chunk) => this.handleChunk(chunk));
        this.unsubClose = pipe.onClose((reason) => this.handlePipeClosed(reason));
        return pipe;
      })().finally(() => {
        this.opening = undefined;
      });
    }
    return this.opening;
  }

  private handlePipeClosed(reason: string): void {
    this.unsubData?.();
    this.unsubClose?.();
    this.unsubData = undefined;
    this.unsubClose = undefined;
    this.pipe = undefined;
    const error = new BrowserDriverError("not_running", `The browser disconnected (${scrubSecrets(reason)}).`);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    for (const conv of this.conversations.values()) {
      conv.tabs = [];
      conv.refs.clear();
      conv.refsEpoch++;
      conv.screencastRunning = false;
      conv.unackedFrames = 0;
      conv.heldButtons.clear();
      conv.heldKeys.clear();
      for (const sub of [...conv.screencastListeners]) sub.close();
      conv.screencastListeners.clear();
      conv.claiming = undefined;
      conv.waitAbort?.abort();
      conv.waitAbort = undefined;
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
  }

  private handleChunk(chunk: Uint8Array): void {
    const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (this.rxBuffer.byteLength + incoming.byteLength > MAX_CDP_BUFFER_BYTES) {
      this.rxBuffer = Buffer.alloc(0);
      void this.pipe?.close();
      return;
    }
    this.rxBuffer = this.rxBuffer.byteLength === 0 ? incoming : Buffer.concat([this.rxBuffer, incoming]);
    let offset = 0;
    for (;;) {
      const nul = this.rxBuffer.indexOf(0, offset);
      if (nul === -1) break;
      const frame = this.rxBuffer.subarray(offset, nul).toString("utf8");
      offset = nul + 1;
      if (!frame) continue;
      let msg: CdpResponse;
      try {
        msg = JSON.parse(frame) as CdpResponse;
      } catch {
        continue;
      }
      this.handleCdpMessage(msg);
    }
    if (offset > 0) {
      this.rxBuffer = offset >= this.rxBuffer.byteLength ? Buffer.alloc(0) : Buffer.from(this.rxBuffer.subarray(offset));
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
    if (!msg.method || !msg.sessionId) return;
    const conv = this.sessionToConv.get(msg.sessionId);
    if (!conv) return;
    const tab = conv.tabs.find((t) => t.sessionId === msg.sessionId);

    if (msg.method === "Page.frameNavigated") {
      const frame = msg.params?.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === "string" && tab) {
        const nextOrigin = authoritativeOriginOf(frame.url);
        tab.url = frame.url;
        tab.origin = nextOrigin;
        conv.refs.clear();
        conv.refsEpoch++;
        // Cross-origin top-level navigation during human takeover pauses input until the controller
        // explicitly confirms the new origin (keeps the IdP/payment page private to the controller!).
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
      if (conv.unackedFrames >= MAX_UNACKED_SCREENCAST) {
        // Backpressure: drop excess frame and ack so Chromium stays paced.
        void this.cdpSend("Page.screencastFrameAck", { sessionId: frameSessionId }, tab.sessionId).catch(() => {});
        return;
      }
      conv.unackedFrames++;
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
      for (const sub of [...conv.screencastListeners]) {
        if (conv.mode === "human-control") {
          const matches = Boolean(conv.controllerSession)
            && sub.controllerSession === conv.controllerSession
            && (!conv.controllerUserId || sub.userId === conv.controllerUserId);
          if (!matches) {
            sub.close();
            continue;
          }
        }
        try {
          sub.send(frame);
        } catch {
          // Individual viewer failure does not block others.
        }
      }
      // Ack only after the hub/listeners accepted the frame.
      void this.cdpSend("Page.screencastFrameAck", { sessionId: frameSessionId }, tab.sessionId)
        .catch(() => {})
        .finally(() => {
          conv.unackedFrames = Math.max(0, conv.unackedFrames - 1);
        });
    }
  }

  private async cdpSend(method: string, params: Record<string, unknown> = {}, sessionId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const pipe = this.pipe;
    if (!pipe || pipe.closed) throw new BrowserDriverError("not_running", "The browser CDP pipe is not open.");
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    const bytes = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0])]);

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
          reject(new BrowserDriverError("protocol", `Browser command ${method} timed out.`));
        }
      }, CDP_CALL_TIMEOUT_MS);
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
    if (!state) {
      state = {
        conversationId,
        profile,
        tabs: [],
        activeTabIndex: 0,
        refsEpoch: 0,
        refs: new Map(),
        sensitiveRefs: new Set(),
        epoch: 0,
        mode: "idle",
        inflightBotOps: new Set(),
        inflightHumanInputs: new Set(),
        opChain: Promise.resolve(),
        heldButtons: new Set(),
        heldKeys: new Set(),
        screencastListeners: new Set(),
        screencastRunning: false,
        screencastSeq: 0,
        unackedFrames: 0,
      };
      this.conversations.set(conversationId, state);
    }
    return state;
  }

  private async ensureActiveTab(state: ConversationBrowserState, signal?: AbortSignal): Promise<TargetTabState> {
    await this.ensurePipe(state.profile, signal);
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
      const evicted = state.tabs.shift();
      if (evicted) {
        this.sessionToConv.delete(evicted.sessionId);
        void this.cdpSend("Target.closeTarget", { targetId: evicted.targetId }).catch(() => {});
        state.activeTabIndex = Math.max(0, state.activeTabIndex - 1);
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
      this.cdpSend("DOM.enable", {}, sessionId, signal),
      this.cdpSend("Accessibility.enable", {}, sessionId, signal),
      this.cdpSend(
        "Emulation.setDeviceMetricsOverride",
        { width: BROWSER_VIEWPORT.width, height: BROWSER_VIEWPORT.height, deviceScaleFactor: 1, mobile: false },
        sessionId,
        signal,
      ),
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

  private assertHumanFence(state: ConversationBrowserState, fence: BrowserFence): void {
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
      if (active) void this.releaseHeldInputs(state, active);
      throw new BrowserDriverError(
        "consent_invalidated",
        `The page navigated to a different origin (${nextOrigin}) during takeover. Confirm the new origin to continue typing.`,
      );
    }
  }

  private async refreshTabMetadata(tab: TargetTabState, signal?: AbortSignal, strict = false): Promise<boolean> {
    try {
      const res = await this.cdpSend(
        "Runtime.evaluate",
        { expression: "JSON.stringify({ url: location.href, origin: location.origin, title: document.title })", returnByValue: true },
        tab.sessionId,
        signal,
      );
      const raw = (res.result as { value?: unknown } | undefined)?.value;
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw) as { url?: string; origin?: string; title?: string };
        if (typeof parsed.url === "string") {
          tab.url = parsed.url;
          tab.origin = authoritativeOriginOf(tab.url);
          if (typeof parsed.title === "string") tab.title = parsed.title;
          return true;
        }
      }
    } catch (error) {
      if (strict) {
        throw new BrowserDriverError(
          "consent_invalidated",
          "Could not verify the current page origin before takeover. Reload the page and try again.",
          { cause: error },
        );
      }
      return false;
    }
    if (strict) {
      throw new BrowserDriverError(
        "consent_invalidated",
        "Could not verify the current page origin before takeover. Reload the page and try again.",
      );
    }
    return false;
  }

  private async isSensitiveFieldFocused(tab: TargetTabState, signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.cdpSend(
        "Runtime.evaluate",
        { expression: SENSITIVE_ACTIVE_ELEMENT_SCRIPT, returnByValue: true },
        tab.sessionId,
        signal,
      );
      if (res.exceptionDetails) return true;
      return (res.result as { value?: unknown } | undefined)?.value === true;
    } catch {
      // Fail closed: if we cannot verify the active element, refuse bot typing/keystrokes.
      return true;
    }
  }

  private async captureObservation(
    state: ConversationBrowserState,
    tab: TargetTabState,
    options: { screenshot: boolean; redact?: boolean; signal?: AbortSignal },
  ): Promise<BrowserObservation> {
    let allFramesRedacted = !options.redact;
    const redactedContexts: number[] = [];
    try {
      if (options.redact) {
        // Fail-closed isolated-world redaction across main frame AND every child iframe (e.g. Stripe/Adyen/OTP frames).
        // If frame enumeration or any frame's isolated-world redaction fails, omit the screenshot rather than claiming redacted!
        allFramesRedacted = false;
        try {
          const treeRes = await this.cdpSend("Page.getFrameTree", {}, tab.sessionId, options.signal);
          const frameIds: string[] = [];
          const collect = (node: { frame?: { id?: string }; childFrames?: Array<{ frame?: { id?: string }; childFrames?: unknown[] }> } | undefined) => {
            if (!node) return;
            if (node.frame?.id) frameIds.push(node.frame.id);
            for (const child of node.childFrames ?? []) {
              collect(child as typeof node);
            }
          };
          collect(treeRes.frameTree as Parameters<typeof collect>[0]);
          if (frameIds.length > 0) {
            let ok = true;
            for (const frameId of frameIds) {
              try {
                const world = await this.cdpSend(
                  "Page.createIsolatedWorld",
                  { frameId, worldName: "botyard-redact", grantUniveralAccess: false },
                  tab.sessionId,
                  options.signal,
                );
                const contextId = typeof world.executionContextId === "number" ? world.executionContextId : undefined;
                if (contextId === undefined) {
                  ok = false;
                  break;
                }
                const frameEval = await this.cdpSend(
                  "Runtime.evaluate",
                  { expression: REDACTION_APPLY_SCRIPT, contextId, returnByValue: true },
                  tab.sessionId,
                  options.signal,
                );
                if (frameEval.exceptionDetails) {
                  ok = false;
                  break;
                }
                redactedContexts.push(contextId);
              } catch {
                ok = false;
                break;
              }
            }
            allFramesRedacted = ok;
          }
        } catch {
          allFramesRedacted = false;
        }
      }
      await this.refreshTabMetadata(tab, options.signal);
      const axRes = await this.cdpSend("Accessibility.getFullAXTree", {}, tab.sessionId, options.signal);
      const nodes = Array.isArray(axRes.nodes) ? (axRes.nodes as RawAxNode[]) : [];
      const { text: rawText, refs, sensitiveRefs } = formatAxTree(nodes, MAX_AX_TEXT_CHARS, { redactValues: Boolean(options.redact) });
      const text = options.redact ? scrubRedactedText(rawText) : rawText;
      state.refs = refs;
      state.sensitiveRefs = sensitiveRefs;
      state.refsEpoch++;

      let screenshot: Uint8Array | undefined;
      if (options.screenshot && (!options.redact || allFramesRedacted)) {
        const shotRes = await this.cdpSend(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 60 },
          tab.sessionId,
          options.signal,
        );
        if (typeof shotRes.data === "string" && shotRes.data.length > 0) {
          const buf = Buffer.from(shotRes.data, "base64");
          screenshot = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
      }

      const tabs: BrowserTab[] = state.tabs.map((t, index) => ({
        index,
        title: t.title,
        url: t.url,
        active: index === state.activeTabIndex,
      }));
      return {
        url: tab.url,
        origin: tab.origin,
        title: tab.title,
        targetId: tab.targetId,
        tabs,
        text,
        refsEpoch: state.refsEpoch,
        ...(screenshot ? { screenshot } : {}),
        width: BROWSER_VIEWPORT.width,
        height: BROWSER_VIEWPORT.height,
        scale: 1,
        ...(options.redact ? { redacted: allFramesRedacted } : {}),
      };
    } finally {
      for (const contextId of redactedContexts) {
        await this.cdpSend("Runtime.evaluate", { expression: REDACTION_CLEAR_SCRIPT, contextId, returnByValue: true }, tab.sessionId).catch(() => {});
      }
    }
  }

  private async resolveRefCenter(
    state: ConversationBrowserState,
    tab: TargetTabState,
    ref: string,
    signal?: AbortSignal,
    expectedRefsEpoch?: number,
  ): Promise<{ x: number; y: number; backendNodeId: number }> {
    if (expectedRefsEpoch !== undefined && expectedRefsEpoch !== state.refsEpoch) {
      throw new BrowserDriverError("stale_ref", `Element reference "${ref}" is from an earlier page state. Call browser_snapshot to get fresh refs.`);
    }
    const backendNodeId = state.refs.get(ref);
    if (backendNodeId === undefined) {
      throw new BrowserDriverError("stale_ref", `Element reference "${ref}" is stale or unknown. Call browser_snapshot to get fresh refs.`);
    }
    await this.cdpSend("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId, signal).catch(() => {});
    const boxRes = await this.cdpSend("DOM.getBoxModel", { backendNodeId }, tab.sessionId, signal);
    const model = boxRes.model as { content?: number[]; border?: number[] } | undefined;
    const quad = model?.border ?? model?.content;
    if (!quad || quad.length < 8) {
      throw new BrowserDriverError("stale_ref", `Element "${ref}" is no longer visible. Call browser_snapshot to refresh.`);
    }
    const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
    const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
    return { x, y, backendNodeId };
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
      return this.captureObservation(state, tab, {
        screenshot: options.screenshot,
        redact: options.redact,
        signal: options.signal,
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
      let tab = await this.ensureActiveTab(state, signal);
      switch (action.kind) {
        case "open": {
          const url = validateBrowserUrl(action.url);
          if (action.newTab) {
            tab = await this.openTab(state, url, signal);
          } else {
            await this.cdpSend("Page.navigate", { url }, tab.sessionId, signal);
            tab.url = url;
            tab.origin = authoritativeOriginOf(url);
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
          await this.cdpSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, tab.sessionId, signal);
          for (let i = 1; i <= clicks; i++) {
            await this.cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i }, tab.sessionId, signal);
            await this.cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i }, tab.sessionId, signal);
          }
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
            const { x, y, backendNodeId } = await this.resolveRefCenter(state, tab, action.ref, signal, fence.refsEpoch);
            await this.cdpSend("DOM.focus", { backendNodeId }, tab.sessionId, signal).catch(async () => {
              await this.cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, tab.sessionId, signal);
              await this.cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, tab.sessionId, signal);
            });
          }
          if (await this.isSensitiveFieldFocused(tab, signal)) {
            throw new BrowserDriverError(
              "sensitive_field",
              "Cannot type into a password, OTP, or payment field. Call request_human_takeover so a person can enter it directly.",
            );
          }
          if (action.clear) {
            await this.dispatchKeyChord(tab.sessionId, "Control+a", signal);
            await this.dispatchKeyChord(tab.sessionId, "Backspace", signal);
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
            const { backendNodeId } = await this.resolveRefCenter(state, tab, action.ref, signal, fence.refsEpoch);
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
              const deadlineAt = this.now() + ms;
              const needle = action.text.toLowerCase();
              while (this.now() < deadlineAt) {
                this.assertBotFence(state, fence);
                const obs = await this.captureObservation(state, tab, { screenshot: false, signal: waitSig });
                if (obs.text.toLowerCase().includes(needle)) return obs;
                await sleepOrWake(200);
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

  private async dispatchKeyChord(sessionId: string, chord: string, signal?: AbortSignal): Promise<void> {
    const parsed = parseKeyChord(chord);
    await this.cdpSend("Input.dispatchKeyEvent", {
      type: parsed.text ? "keyDown" : "rawKeyDown",
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
      modifiers: parsed.modifiers,
      ...(parsed.text ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
    }, sessionId, signal);
    await this.cdpSend("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
      modifiers: parsed.modifiers,
    }, sessionId, signal);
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

        // 3. Ensure active tab & read authoritative browser-reported origin/target (fail-closed).
        const tab = await this.ensureActiveTab(state, options.signal);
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
    if (!options.force) {
      if (state.mode !== "human-control") {
        throw new BrowserDriverError("stale_fence", "Human takeover is not active for this browser session.");
      }
      const epochOk = options.rollback
        ? state.epoch >= options.epoch
        : options.epoch === state.epoch;
      if (!epochOk) {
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
      url: observation?.url ?? tab?.url,
      origin: observation?.origin ?? tab?.origin,
      title: observation?.title ?? tab?.title,
      targetId: tab?.targetId,
      ...(observation ? { observation } : {}),
    };
  }

  private async releaseHeldInputs(state: ConversationBrowserState, tab: TargetTabState): Promise<void> {
    const buttons = [...state.heldButtons];
    state.heldButtons.clear();
    const mapBtn = (b: 0 | 1 | 2) => (b === 1 ? "middle" : b === 2 ? "right" : "left");
    for (const b of buttons) {
      await this.cdpSend("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: 0, y: 0, button: mapBtn(b), clickCount: 1,
      }, tab.sessionId).catch(() => {});
    }
    const keys = [...state.heldKeys];
    state.heldKeys.clear();
    for (const code of keys) {
      await this.cdpSend("Input.dispatchKeyEvent", { type: "keyUp", code, key: code }, tab.sessionId).catch(() => {});
    }
  }

  async input(conversationId: string, options: {
    fence: BrowserFence;
    events: BrowserInputEvent[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; epoch: number }> {
    const state = this.conversations.get(conversationId);
    if (!state) throw new BrowserDriverError("stale_fence", "No active browser session for this conversation.");
    this.assertHumanFence(state, options.fence);
    const tab = state.tabs[state.activeTabIndex];
    if (!tab) throw new BrowserDriverError("not_running", "No active browser tab.");
    const mapBtn = (b: 0 | 1 | 2) => (b === 1 ? "middle" : b === 2 ? "right" : "left");

    const run = (async () => {
      for (const ev of options.events) {
        this.assertHumanFence(state, options.fence);
        if (ev.t === "move") {
          await this.cdpSend("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: Math.round(ev.x * BROWSER_VIEWPORT.width),
            y: Math.round(ev.y * BROWSER_VIEWPORT.height),
          }, tab.sessionId, options.signal);
        } else if (ev.t === "down" || ev.t === "up") {
          if (ev.t === "down") state.heldButtons.add(ev.b);
          else state.heldButtons.delete(ev.b);
          await this.cdpSend("Input.dispatchMouseEvent", {
            type: ev.t === "down" ? "mousePressed" : "mouseReleased",
            x: Math.round(ev.x * BROWSER_VIEWPORT.width),
            y: Math.round(ev.y * BROWSER_VIEWPORT.height),
            button: mapBtn(ev.b),
            clickCount: 1,
          }, tab.sessionId, options.signal);
        } else if (ev.t === "wheel") {
          await this.cdpSend("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: Math.round(ev.x * BROWSER_VIEWPORT.width),
            y: Math.round(ev.y * BROWSER_VIEWPORT.height),
            deltaX: ev.dx,
            deltaY: ev.dy,
          }, tab.sessionId, options.signal);
        } else if (ev.t === "key") {
          if (ev.down) state.heldKeys.add(ev.code);
          else state.heldKeys.delete(ev.code);
          const printable = ev.down && ev.key.length === 1 && ((ev.mods ?? 0) & (1 | 2 | 4)) === 0;
          await this.cdpSend("Input.dispatchKeyEvent", {
            type: ev.down ? (printable ? "keyDown" : "rawKeyDown") : "keyUp",
            code: ev.code,
            key: ev.key,
            modifiers: ev.mods ?? 0,
            ...(printable ? { text: ev.key, unmodifiedText: ev.key } : {}),
          }, tab.sessionId, options.signal);
        } else if (ev.t === "text") {
          await this.cdpSend("Input.insertText", { text: ev.s }, tab.sessionId, options.signal);
        }
      }
      return { ok: true as const, epoch: state.epoch };
    })();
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
    const stopIfEmpty = async () => {
      if (state.screencastListeners.size === 0 && state.screencastRunning && !this.closed && this.pipe && !this.pipe.closed) {
        state.screencastRunning = false;
        await this.cdpSend("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
      }
    };
    const closeSub = () => {
      if (closed) return;
      closed = true;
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
              quality: 55,
              maxWidth: BROWSER_VIEWPORT.width,
              maxHeight: BROWSER_VIEWPORT.height,
              everyNthFrame: 1,
            }, tab.sessionId, options.signal);
          } catch {
            state.screencastRunning = false;
          }
        }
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

  async fenceLifecycle(reason: "snapshot" | "restore" | "disconnect"): Promise<(() => void) | void> {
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
    for (const state of this.conversations.values()) {
      state.claiming = undefined;
      state.waitAbort?.abort();
      state.waitAbort = undefined;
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
    await this.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    const pipe = this.pipe;
    this.handlePipeClosed("closed");
    if (pipe && !pipe.closed) {
      await pipe.close().catch(() => {});
    }
  }
}
