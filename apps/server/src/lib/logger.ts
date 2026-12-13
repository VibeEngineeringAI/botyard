import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFormat = "json" | "pretty";
export interface LogContext {
  requestId?: string;
  traceId?: string;
  spanId?: string;
  userId?: string;
  role?: string;
  via?: string;
  hostId?: string;
  service?: string;
}

const contexts = new AsyncLocalStorage<LogContext>();
export const currentLogContext = () => contexts.getStore();
export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  return contexts.run({ ...ctx }, fn);
}
export function updateLogContext(patch: Partial<LogContext>): void {
  const ctx = contexts.getStore();
  if (ctx) Object.assign(ctx, patch);
}

const levels = { debug: 10, info: 20, warn: 30, error: 40 };
const isLevel = (value: unknown): value is LogLevel => typeof value === "string" && Object.hasOwn(levels, value);
const sensitive = /(?:authorization|cookie|password|secret|token|apikey|privatekey|credential)s?$/i;
export const isSensitiveLogKey = (key: string) => sensitive.test(key.replace(/[-_.\s]/g, "")) || /secret[-_.]?key/i.test(key);
const masked = "[REDACTED]";

function redactString(text: string, secrets: readonly string[]): string {
  // Dropping oversize strings whole avoids exposing half a credential at a truncation boundary.
  if (text.length > 16_384) return "[Truncated]";
  text = text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, masked)
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer " + masked)
    .replace(/(\b[a-z][a-z\d+.\-]*:\/\/)[^/\s?#@]+@/gi, "$1" + masked + "@")
    .replace(/\bv[12]\.[A-Za-z0-9_+.=/-]+/g, masked);
  for (const secret of secrets) {
    if (secret && text.includes(secret)) text = text.replaceAll(secret, () => masked);
  }
  return text;
}

export function redactLogValue(value: unknown, extraSecrets: readonly string[] = []): unknown {
  const secrets = extraSecrets.toSorted((a, b) => b.length - a.length);
  const visiting = new WeakSet<object>();
  let remaining = 256;
  function visit(item: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 8) return "[Truncated]";
    if (typeof item === "string") return redactString(item, secrets);
    if (typeof item === "bigint") return redactString(String(item), secrets);
    if (item === null || typeof item !== "object") return typeof item === "function" ? "[Function]" : item;
    if (visiting.has(item)) return "[Circular]";
    visiting.add(item);
    try {
      if (item instanceof Error) {
        const err: Record<string, unknown> = { name: item.name, message: item.message };
        if ("code" in item) err.code = item.code;
        if ("status" in item) err.status = item.status;
        if (typeof item.stack === "string") err.stack = redactString(item.stack, secrets).slice(0, 4096);
        return visit(err, depth + 1);
      }
      if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return "[Binary]";
      if (Array.isArray(item)) {
        const out: unknown[] = [];
        for (let i = 0; i < Math.min(item.length, 48) && remaining > 0; i++) out.push(visit(item[i], depth + 1));
        if (out.length < item.length) out.push("[Truncated]");
        return out;
      }
      const out: Record<string, unknown> = Object.create(null);
      let keys = 0;
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if (++keys > 48 || remaining <= 0) break;
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        const cleanKey = redactString(key, secrets);
        if (isSensitiveLogKey(key)) out[cleanKey] = masked;
        else if (descriptor && "value" in descriptor && descriptor.value !== undefined) out[cleanKey] = visit(descriptor.value, depth + 1);
      }
      return out;
    } catch {
      // Getters, revoked proxies and nonstandard Error subclasses can throw while being inspected.
      return "[Unserializable]";
    } finally {
      visiting.delete(item);
    }
  }
  return visit(value, 0);
}

type Fields = Record<string, unknown>;
type LogFn = (scope: string, message: string, extra?: Fields) => void;
export interface Logger extends LogFn {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  child(fields: Fields): Logger;
  redact(value: unknown): unknown;
  /**
   * Writes a plain-text block for a person watching the console, such as the setup code banner.
   * It goes to stderr, so stdout stays one JSON record per line for log shippers. It is not a log
   * record: log the same fact as well. Skipped when the logger is silent. It is not redacted, so pass
   * only text meant for the operator's eyes.
   */
  notice(text: string): void;
}
export interface LoggerOptions {
  env?: Record<string, string | undefined>;
  level?: LogLevel;
  format?: LogFormat;
  service?: string;
  hostId?: string;
  silent?: boolean;
  now?: () => number;
  getActiveSecrets?: () => readonly string[];
  /** Receives one formatted line, including its terminating newline. */
  write?: (line: string) => void;
  /** Receives a `notice` block, including its terminating newline. Default: stderr. */
  writeNotice?: (text: string) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const env = options.env ?? process.env;
  const level = options.level ?? (isLevel(env.BOTYARD_LOG_LEVEL) ? env.BOTYARD_LOG_LEVEL : "info");
  const configured = options.format ?? env.BOTYARD_LOG_FORMAT;
  const format = configured === "json" || configured === "pretty" ? configured
    : env.NODE_ENV === "production" || !process.stdout.isTTY ? "json" : "pretty";
  const service = options.service ?? env.OTEL_SERVICE_NAME ?? "botyard-server";
  const hostId = options.hostId ?? env.BOTYARD_HOST_ID ?? hostname();
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  const writeNotice = options.writeNotice ?? ((text: string) => process.stderr.write(text));
  const notice = (text: string) => {
    if (!options.silent) writeNotice(text.endsWith("\n") ? text : text + "\n");
  };
  const redact = (value: unknown) => redactLogValue(value, options.getActiveSecrets?.());
  function bind(fields: Fields): Logger {
    function emit(severity: LogLevel, scope: string, msg: string, extra?: Fields): void {
      if (options.silent || levels[severity] < levels[level]) return;
      const extras = { ...(redact({ service, hostId }) as Fields), ...(redact(fields) as Fields), ...(redact(extra) as Fields) };
      const meta = redact({ ...currentLogContext(), scope, msg }) as Fields;
      const ts = new Date((options.now ?? Date.now)()).toISOString();
      const record = { ...extras, ...meta, ts, level: severity };
      if (format === "json") write(JSON.stringify(record) + "\n");
      else {
        const { scope: area, msg: message, ts: time, level: priority, ...detail } = record as Fields;
        const oneLine = (s: unknown) => JSON.stringify(String(s)).slice(1, -1);
        const pairs = Object.entries(detail).filter(([, v]) => v !== undefined)
          .map(([k, v]) => oneLine(k) + "=" + JSON.stringify(v));
        write(`${time} ${String(priority).toUpperCase()} [${oneLine(area)}] ${oneLine(message)} ${pairs.join(" ")}\n`);
      }
    }
    const log: LogFn = (scope, message, extra) => {
      const explicit = Object.getOwnPropertyDescriptor(extra ?? {}, "level")?.value;
      const severity = isLevel(explicit) ? explicit : extra && Object.hasOwn(extra, "error") ? "error" : isLevel(scope) ? scope : "info";
      emit(severity, scope, message, extra);
    };
    return Object.assign(log, {
      debug: emit.bind(null, "debug"), info: emit.bind(null, "info"),
      warn: emit.bind(null, "warn"), error: emit.bind(null, "error"),
      child: (patch: Fields) => bind({ ...fields, ...patch }), redact, notice,
    });
  }
  return bind({});
}
