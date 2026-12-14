import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { DocumentStore, ObjectStore } from "@botyard/core";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { currentLogContext, redactLogValue, runWithLogContext, type Logger } from "./logger.ts";

type Attributes = Record<string, string | boolean | number>;
type Labels = Record<string, string>;
type Env = Record<string, string | undefined>;
const scope = { name: "botyard" };
const latencyBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const unixNanos = (ms: number) => BigInt(Math.round(ms * 1e3)) * 1000n;
const epochNow = () => performance.timeOrigin + performance.now();

function attributes(values: Attributes) {
  return Object.entries(values).map(([key, v]) => ({
    key, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : { doubleValue: v },
  }));
}

interface Series {
  labels: Labels;
  value: number;
  count: number;
  buckets: number[];
}

function labelText(labels: Labels) {
  const pairs = Object.entries(labels).map(([k, v]) =>
    k + '="' + v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"') + '"');
  return pairs.length ? "{" + pairs.join(",") + "}" : "";
}

class Metric {
  readonly name: string;
  readonly kind: "counter" | "gauge" | "histogram";
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly series = new Map<string, Series>();
  readonly started = unixNanos(epochNow()).toString();

  constructor(name: string, kind: Metric["kind"], help: string, labelNames: string[]) {
    this.name = name;
    this.kind = kind;
    this.help = help;
    this.labelNames = labelNames;
    if (!labelNames.length) this.point({});
  }

  protected point(labels: Labels) {
    let values = this.labelNames.map((key) => String(labels[key] ?? "").slice(0, 256));
    let key = JSON.stringify(values);
    let point = this.series.get(key);
    if (!point) {
      // Reserve a series for overflow so excess cardinality still contributes to totals.
      if (this.series.size >= 255) {
        key = "overflow";
        point = this.series.get(key);
        if (point) return point;
        values = values.map(() => "__overflow__");
        // A caller may already have used these exact label values.
        const existing = this.series.get(JSON.stringify(values));
        if (existing) return existing;
      }
      point = {
        labels: Object.fromEntries(this.labelNames.map((label, index) => [label, values[index]!])),
        value: 0, count: 0, buckets: this.kind === "histogram" ? Array<number>(latencyBuckets.length + 1).fill(0) : [],
      };
      this.series.set(key, point);
    }
    return point;
  }

  prometheus(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.kind}`];
    for (const p of this.series.values()) {
      const labels = labelText(p.labels);
      if (this.kind !== "histogram") lines.push(`${this.name}${labels} ${p.value}`);
      else {
        let cumulative = 0;
        p.buckets.forEach((count, index) => {
          cumulative += count;
          const le = String(latencyBuckets[index] ?? "+Inf");
          lines.push(`${this.name}_bucket${labelText({ ...p.labels, le })} ${cumulative}`);
        });
        lines.push(`${this.name}_sum${labels} ${p.value}`, `${this.name}_count${labels} ${p.count}`);
      }
    }
    return lines;
  }

  otlp(timeUnixNano: string) {
    const dataPoints = Array.from(this.series.values(), (p) => {
      const common = { attributes: attributes(p.labels), startTimeUnixNano: this.started, timeUnixNano };
      return this.kind === "histogram" ? {
        ...common, sum: p.value, count: String(p.count), explicitBounds: latencyBuckets, bucketCounts: p.buckets.map(String),
      } : { ...common, asDouble: p.value };
    });
    const data = this.kind === "counter" ? { sum: { dataPoints, aggregationTemporality: 2, isMonotonic: true } }
      : this.kind === "histogram" ? { histogram: { dataPoints, aggregationTemporality: 2 } } : { gauge: { dataPoints } };
    return { name: this.name, description: this.help, ...data };
  }
}

class Counter extends Metric {
  inc(labels: Labels = {}, amount = 1) {
    if (amount >= 0 && Number.isFinite(amount)) this.point(labels).value += amount;
  }
}
class Gauge extends Metric {
  set(value: number, labels: Labels = {}) {
    if (Number.isFinite(value)) this.point(labels).value = value;
  }
  add(amount: number, labels: Labels = {}) {
    if (Number.isFinite(amount)) this.point(labels).value += amount;
  }
}
class Histogram extends Metric {
  observe(labels: Labels, seconds: number) {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const p = this.point(labels);
    p.value += seconds;
    p.count++;
    const index = latencyBuckets.findIndex((limit) => seconds <= limit);
    p.buckets[index < 0 ? latencyBuckets.length : index]!++;
  }
}

function createMetrics() {
  const counter = (name: string, help: string, ...labels: string[]) => new Counter("botyard_" + name, "counter", help, labels);
  const gauge = (name: string, help: string) => new Gauge(name, "gauge", help, []);
  const histogram = (name: string, help: string, ...labels: string[]) => new Histogram("botyard_" + name, "histogram", help, labels);
  return {
    httpRequests: counter("http_requests_total", "Completed HTTP requests.", "method", "route", "status_class"),
    httpRequestDuration: histogram("http_request_duration_seconds", "Time until an HTTP response is ready.", "method", "route"),
    sseStreamsActive: gauge("botyard_sse_streams_active", "Currently open server-sent event streams."),
    storeOps: counter("store_ops_total", "Completed storage operations.", "store", "op", "outcome"),
    storeOpDuration: histogram("store_op_duration_seconds", "Storage operation latency.", "store", "op"),
    llmCalls: counter("llm_calls_total", "Completed model calls.", "task", "provider", "outcome", "fallback"),
    llmTokens: counter("llm_tokens_total", "Tokens consumed by model calls.", "kind"),
    llmCostUsd: counter("llm_cost_usd_total", "Cumulative model cost in USD.", "task"),
    queueJobs: counter("queue_jobs_total", "Completed job attempts.", "queue", "outcome"),
    queueJobDuration: histogram("queue_job_duration_seconds", "Job attempt duration.", "queue"),
    computerOps: counter("computer_ops_total", "Completed computer operations.", "op", "outcome"),
    computerOpDuration: histogram("computer_op_duration_seconds", "Computer operation latency.", "op"),
    computersActive: gauge("botyard_computers_active", "Currently active computers."),
    authAttempts: counter("auth_attempts_total", "Authentication attempts.", "method", "outcome"),
    secretsDecrypt: counter("secrets_decrypt_total", "Secret decryptions.", "key_id", "format", "needs_rotation"),
    rss: gauge("process_resident_memory_bytes", "Resident memory size in bytes."),
    heap: gauge("nodejs_heap_used_bytes", "Used V8 heap in bytes."),
    eventLoopLag: gauge("nodejs_eventloop_lag_seconds", "Mean event loop delay in seconds."),
  };
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  tracestate?: string;
}

export function parseTraceparent(header: string | null | undefined): TraceContext | undefined {
  if (!header) return;
  const match = /^([a-f0-9]{2})-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})(-\S+)?$/.exec(header.trim());
  if (!match || match[1] === "ff" || (match[1] === "00" && match[5])) return;
  if (/^0+$/.test(match[2]!) || /^0+$/.test(match[3]!)) return;
  return { traceId: match[2]!, spanId: match[3]!, traceFlags: Number.parseInt(match[4]!, 16) };
}

export const formatTraceparent = (ctx: TraceContext) =>
  `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags.toString(16).padStart(2, "0")}`;

function parseTracestate(header: string | undefined): string | undefined {
  if (!header || header.length > 512) return;
  const entries = header.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length > 32 || !entries.length) return;
  const keys = new Set<string>();
  for (const entry of entries) {
    const pair = /^([a-z][a-z\d_*/-]{0,255}|[a-z\d][a-z\d_*/-]{0,240}@[a-z][a-z\d_*/-]{0,13})=([\x20-\x2b\x2d-\x3c\x3e-\x7e]{1,256})$/.exec(entry);
    if (!pair || keys.has(pair[1]!)) return;
    keys.add(pair[1]!);
  }
  return entries.join(",");
}

interface ActiveSpan extends TraceContext {
  name: string;
  attrs: Attributes;
  failed: boolean;
}

const spans = new AsyncLocalStorage<ActiveSpan>();
export const currentSpan = () => spans.getStore();

export function injectTraceHeaders(headers: Headers, ctx: TraceContext | undefined = currentSpan()): Headers {
  if (ctx) {
    headers.set("traceparent", formatTraceparent(ctx));
    if (ctx.tracestate) headers.set("tracestate", ctx.tracestate);
    else headers.delete("tracestate");
  }
  return headers;
}

function parsePairs(raw = ""): Labels {
  const pairs: Labels = Object.create(null);
  for (const entry of raw.split(",")) {
    const index = entry.indexOf("=");
    if (index <= 0) continue;
    try {
      pairs[entry.slice(0, index).trim()] = decodeURIComponent(entry.slice(index + 1).trim());
    } catch {
      // Ignore a malformed percent-encoded environment entry.
    }
  }
  return pairs;
}

export interface TelemetryOptions {
  env?: Env;
  fetch?: typeof fetch;
  flushIntervalMs?: number;
  maxQueuedSpans?: number;
  traceStore?: boolean;
  /** Receives diagnostic counts and HTTP status only. */
  log?: Logger;
}

export function createTelemetry(options: TelemetryOptions = {}) {
  const env = options.env ?? process.env;
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "");
  const traceUrl = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || (base && base + "/v1/traces");
  const metricsUrl = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || (base && base + "/v1/metrics");
  const resourceAttrs = parsePairs(env.OTEL_RESOURCE_ATTRIBUTES);
  resourceAttrs["service.name"] = env.OTEL_SERVICE_NAME || resourceAttrs["service.name"] || "botyard-server";
  const resource = { attributes: attributes(resourceAttrs) };
  const headers = new Headers();
  for (const [key, value] of Object.entries(parsePairs(env.OTEL_EXPORTER_OTLP_HEADERS))) {
    try {
      headers.set(key, value);
    } catch {
      options.log?.warn("telemetry", "Ignoring a malformed collector header.");
    }
  }
  headers.set("content-type", "application/json");
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG || 1);
  const sampleRate = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 1;
  const metrics = createMetrics();
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const capacity = Math.max(1, Math.min(8192, Math.floor(options.maxQueuedSpans || 1024)));
  const traceStore = options.traceStore ?? env.BOTYARD_TRACE_STORE === "1";
  let stopped = false;

  function snapshot() {
    const mem = process.memoryUsage();
    metrics.rss.set(mem.rss);
    metrics.heap.set(mem.heapUsed);
    metrics.eventLoopLag.set(Number.isFinite(lag.mean) ? lag.mean / 1e9 : 0);
    return Object.values(metrics);
  }

  function renderPrometheusMetrics() {
    return snapshot().flatMap((m) => m.prometheus()).join("\n") + "\n";
  }

  function completed(span: ActiveSpan, parent: TraceContext | undefined, started: number, kind: number) {
    const redact = options.log?.redact ?? redactLogValue;
    const attrs: Attributes = Object.create(null);
    for (const [key, value] of Object.entries(redact(span.attrs) as Attributes).slice(0, 32)) {
      if (typeof value === "string") attrs[key.slice(0, 128)] = value.slice(0, 512);
      else if (typeof value === "boolean" || Number.isFinite(value)) attrs[key.slice(0, 128)] = value;
    }
    return {
      traceId: span.traceId, spanId: span.spanId, parentSpanId: parent?.spanId,
      traceState: span.tracestate, flags: span.traceFlags, name: String(redact(span.name)).slice(0, 256), kind,
      startTimeUnixNano: String(unixNanos(started)), endTimeUnixNano: String(unixNanos(epochNow())),
      attributes: attributes(attrs), status: { code: span.failed ? 2 : 0 },
    };
  }
  let queue: ReturnType<typeof completed>[] = [];
  function finish(span: ActiveSpan, parent: TraceContext | undefined, started: number, kind: number) {
    if (!traceUrl || stopped || !(span.traceFlags & 1)) return;
    if (queue.length >= capacity) queue.shift();
    queue.push(completed(span, parent, started, kind));
  }

  function startSpan(name: string, attrs: Attributes, parent?: TraceContext): ActiveSpan {
    return {
      traceId: parent?.traceId ?? randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"),
      traceFlags: parent?.traceFlags ?? Number(Math.random() < sampleRate), tracestate: parent?.tracestate,
      attrs: { ...attrs }, name, failed: false,
    };
  }

  async function withSpan<T>(name: string, attrs: Attributes, fn: (span: ActiveSpan) => T | Promise<T>,
    parent: TraceContext | null | undefined = currentSpan(), kind = 1): Promise<T> {
    const started = epochNow();
    const span = startSpan(name, attrs, parent ?? undefined);
    return spans.run(span, () => runWithLogContext({ ...currentLogContext(), traceId: span.traceId, spanId: span.spanId }, async () => {
      try {
        return await fn(span);
      } catch (error) {
        span.failed = true;
        throw error;
      } finally {
        finish(span, parent ?? undefined, started, kind);
      }
    }));
  }

  function storeOperation<T>(store: string, op: string, fn: () => Promise<T>): Promise<T> {
    const parent = currentSpan();
    const sampled = parent && (parent.traceFlags & 1);
    const labels = { store, op };
    const name = store + "." + op;
    const started = epochNow();
    const record = (outcome: "ok" | "error") => {
      const duration = (epochNow() - started) / 1000;
      metrics.storeOps.inc({ ...labels, outcome });
      metrics.storeOpDuration.observe(labels, duration);
      if (traceUrl && sampled && !traceStore && (outcome === "error" || duration > 0.1)) {
        const span = startSpan(name, labels, parent);
        span.failed = outcome === "error";
        finish(span, parent, started, 3);
      }
    };
    let pending: Promise<T>;
    try {
      pending = sampled && traceStore ? withSpan(name, labels, fn, parent, 3) : fn();
    } catch (error) {
      record("error");
      throw error;
    }
    void pending.then(
      () => record("ok"),
      () => record("error"),
    );
    return pending;
  }

  const interval = Math.max(1, Math.min(2_147_483_647, Math.floor(options.flushIntervalMs || 10_000)));
  const backoff = new Map<string, { next: number; failures: number }>();
  function defer(url: string, retryAfter?: string | null) {
    const failures = Math.min(16, (backoff.get(url)?.failures ?? 0) + 1);
    const baseDelay = Math.min(60_000, interval * 2 ** (failures - 1));
    let delay = baseDelay * (0.5 + Math.random());
    if (retryAfter) {
      const serverDelay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(serverDelay)) delay = Math.max(delay, serverDelay);
    }
    backoff.set(url, { next: Date.now() + delay, failures });
  }

  async function post(url: string, payload: unknown): Promise<"ok" | "retry" | "drop"> {
    try {
      const response = await (options.fetch ?? fetch)(url, {
        method: "POST", headers, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      if (response.ok) {
        backoff.delete(url);
        return "ok";
      }
      options.log?.warn("telemetry", "Collector rejected a telemetry batch.", { status: response.status });
      if ([429, 502, 503, 504].includes(response.status)) {
        defer(url, response.headers.get("retry-after"));
        return "retry";
      }
      backoff.delete(url);
      return "drop";
    } catch {
      defer(url);
      options.log?.warn("telemetry", "Telemetry collector is unreachable.");
      return "retry";
    }
  }

  async function exportTraces() {
    if (!traceUrl || !queue.length || (backoff.get(traceUrl)?.next ?? 0) > Date.now()) return;
    const batch = queue;
    queue = [];
    const result = await post(traceUrl, { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: batch }] }] });
    if (result === "retry") queue = batch.concat(queue).slice(-capacity);
  }

  async function exportMetrics() {
    if (!metricsUrl || (backoff.get(metricsUrl)?.next ?? 0) > Date.now()) return;
    const time = String(unixNanos(epochNow()));
    const data = snapshot().filter((m) => m.series.size).map((m) => m.otlp(time));
    await post(metricsUrl, { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: data }] }] });
  }

  let pending: Promise<void> | undefined;
  function flush(): Promise<void> {
    return pending ??= Promise.all([exportTraces(), exportMetrics()]).then(() => {}).finally(() => { pending = undefined; });
  }
  const timer = traceUrl || metricsUrl ? setInterval(() => { void flush(); }, interval).unref() : undefined;
  let closing: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    if (!closing) {
      stopped = true;
      clearInterval(timer);
      lag.disable();
      closing = (async () => {
        await pending;
        await flush();
        queue = [];
      })();
    }
    return closing;
  }
  return { metrics, withSpan, storeOperation, renderPrometheusMetrics, flush, shutdown };
}
export type Telemetry = ReturnType<typeof createTelemetry>;
export const renderPrometheusMetrics = (telemetry: Telemetry) => telemetry.renderPrometheusMetrics();

function instrument<T extends DocumentStore | ObjectStore>(target: T, store: string, methods: string[], telemetry: Telemetry): T {
  const wrapper = Object.create(target) as Record<string, unknown>;
  for (const key of methods) {
    if (typeof (target as unknown as Record<string, unknown>)[key] !== "function") continue;
    wrapper[key] = (...args: unknown[]) =>
      telemetry.storeOperation(store, key, () => {
        const fn = (target as unknown as Record<string, unknown>)[key] as (...a: unknown[]) => Promise<unknown>;
        return Reflect.apply(fn, target, args);
      });
  }
  return wrapper as T;
}
export const instrumentDocumentStore = (docs: DocumentStore, telemetry: Telemetry) =>
  instrument(docs, "document", ["get", "put", "delete", "query", "transact", "ping", "close"], telemetry);
export const instrumentObjectStore = (objects: ObjectStore, telemetry: Telemetry) =>
  instrument(objects, "object", ["get", "put", "head", "delete", "list", "signedUrl", "ping", "close"], telemetry);

export function observabilityMiddleware(options: {
  logger: Logger; telemetry: Telemetry; pathSanitizer?: (path: string) => string; logRequests?: boolean;
}): MiddlewareHandler {
  return async (c, next) => {
    const { logger, telemetry } = options;
    const provided = c.req.header("x-request-id");
    const requestId = provided && /^[a-zA-Z0-9._:-]{1,128}$/.test(provided) ? provided : randomUUID();
    const parent = parseTraceparent(c.req.header("traceparent"));
    if (parent) parent.tracestate = parseTracestate(c.req.header("tracestate"));
    const template = routePath(c, -1);
    let route = template && template !== "*" && template !== "/*" ? template : "unmatched";
    route = (options.pathSanitizer?.(route) ?? route)
      .replace(/(\/api\/library\/download\/)[^/]+/g, "$1:token")
      .replace(/\/(?!:token(?:\/|$))(?::[\w-]+|(?:conv|bot|cmp)_[^/]+|[0-9a-f]{8}(?:-[0-9a-f]+){4}|\d+)(?=\/|$)/gi, "/:id");
    const method = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/.test(c.req.method) ? c.req.method : "OTHER";
    const started = performance.now();
    await runWithLogContext({ requestId }, () => telemetry.withSpan(method + " " + route, {
      "http.request.method": method, "http.route": route,
    }, async (span) => {
      c.header("X-Request-Id", requestId);
      c.header("traceparent", formatTraceparent(span));
      let failed = true;
      try {
        await next();
        failed = false;
      } finally {
        const status = failed ? 500 : c.res.status;
        const durationMs = performance.now() - started;
        c.header("X-Request-Id", requestId);
        c.header("traceparent", formatTraceparent(span));
        c.header("Server-Timing", "total;dur=" + durationMs.toFixed(2), { append: true });
        span.attrs["http.response.status_code"] = status;
        span.failed = status >= 500;
        telemetry.metrics.httpRequests.inc({ method, route, status_class: Math.floor(status / 100) + "xx" });
        telemetry.metrics.httpRequestDuration.observe({ method, route }, durationMs / 1000);
        if (options.logRequests !== false) {
          // Health checks, and wake-ups between server processes (one per shared write), would drown out the rest.
          const routine = route === "/api/health" || route.startsWith("/api/health/") || (route === "/internal/events/wake" && status === 204);
          const level = routine ? "debug" : status >= 500 ? "error" : "info";
          logger[level]("http", method + " " + route, { method, route, status, durationMs });
        }
      }
    }, parent ?? null, 2));
  };
}

export async function startMetricsServer(options: {
  port?: number; host?: string; telemetry: Telemetry; log?: (scope: string, message: string, fields?: Record<string, unknown>) => void;
}) {
  const configured = options.port ?? process.env.BOTYARD_METRICS_PORT;
  if (configured === undefined || configured === "") return;
  const port = Number(configured);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("The metrics port must be a valid port number.");
  const host = options.host ?? process.env.BOTYARD_METRICS_HOST ?? "127.0.0.1";
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(options.telemetry.renderPrometheusMetrics());
    } else if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("ok\n");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not determine the metrics port.");
  options.log?.("metrics", "Metrics server listening.", { host, port: address.port });
  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
