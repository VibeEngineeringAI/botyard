import { MemoryDocumentStore, MemoryObjectStore } from "@botyard/core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createLogger, currentLogContext, updateLogContext } from "./logger.ts";
import {
  createTelemetry, currentSpan, formatTraceparent, injectTraceHeaders, instrumentDocumentStore,
  instrumentObjectStore, observabilityMiddleware, parseTraceparent, startMetricsServer, type TelemetryOptions,
} from "./telemetry.ts";

const incoming = "00-0123456789abcdef0123456789abcdef-1234567890abcdef-01";
function collector(options: TelemetryOptions = {}) {
  const post = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const telemetry = createTelemetry({ fetch: post, ...options, env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector/base/", ...options.env } });
  function payload(path: string) {
    const call = post.mock.calls.find(([url]) => url === "http://collector/" + path);
    expect(call, "collector request " + path).toBeDefined();
    return JSON.parse(String(call![1]!.body));
  }
  return { post, telemetry, payload };
}

describe("trace correlation and OTLP", () => {
  it("parses and formats trace IDs and rejects malformed, zero, or forbidden IDs and versions", () => {
    const expected = { traceId: "0123456789abcdef0123456789abcdef", spanId: "1234567890abcdef", traceFlags: 1 };
    expect(parseTraceparent(incoming)).toEqual(expected);
    expect(formatTraceparent(expected)).toBe(incoming);
    expect(parseTraceparent(incoming.replace(/^00/, "01") + "-future")).toEqual(expected);
    for (const header of [undefined, incoming + "-extra", incoming.toUpperCase(), incoming.replace(/^00/, "ff"),
      incoming.replace(expected.spanId, "0".repeat(16)), incoming.replace(expected.traceId, "0".repeat(32)), incoming.slice(1)]) {
      expect(parseTraceparent(header)).toBeUndefined();
    }
  });

  it("parents overlapping spans correctly, restores log context and exports OTLP JSON with signal-specific URLs", async () => {
    const { telemetry, payload, post } = collector({ env: {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector/traces", OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://collector/metrics",
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=local%20test,service.name=default", OTEL_SERVICE_NAME: "my-api",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20example,X-Source=test",
    } });
    const parent = parseTraceparent(incoming)!;
    await telemetry.withSpan("server", { code: 201, cached: false }, async (root) => {
      expect(currentLogContext()).toMatchObject({ spanId: root.spanId });
      const result = await Promise.all(["a", "b"].map((name) => telemetry.withSpan(name, {}, async (child) => {
        await Promise.resolve();
        expect(currentSpan()).toBe(child);
        expect(currentLogContext()?.spanId).toBe(child.spanId);
        expect(injectTraceHeaders(new Headers()).get("traceparent")).toBe(formatTraceparent(child));
        return child.spanId;
      })));
      expect(result[0]).not.toBe(result[1]);
      await expect(telemetry.withSpan("failure", {}, () => { throw new Error("private message"); })).rejects.toThrow();
      expect(currentSpan()).toBe(root);
    }, parent, 2);
    expect(currentSpan()).toBeUndefined();
    await telemetry.shutdown();
    expect(post).toHaveBeenCalledTimes(2);
    const init = post.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer example");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    const resource = payload("traces").resourceSpans[0];
    expect(resource.resource.attributes).toEqual(expect.arrayContaining([
      { key: "service.name", value: { stringValue: "my-api" } },
      { key: "deployment.environment.name", value: { stringValue: "local test" } },
    ]));
    const [a, b, failure, root] = resource.scopeSpans[0].spans;
    expect(root).toMatchObject({ name: "server", kind: 2, traceId: parent.traceId, parentSpanId: parent.spanId });
    expect(root.attributes).toContainEqual({ key: "cached", value: { boolValue: false } });
    expect(root.attributes).toContainEqual({ key: "code", value: { doubleValue: 201 } });
    for (const child of [a, b, failure]) {
      expect(child).toMatchObject({ parentSpanId: root.spanId, traceId: root.traceId, kind: 1 });
      expect(BigInt(child.startTimeUnixNano)).toBeLessThanOrEqual(BigInt(child.endTimeUnixNano));
    }
    expect(failure.status).toEqual({ code: 2 });
    expect(JSON.stringify(failure)).not.toContain("private message");
    expect(payload("metrics").resourceMetrics[0].scopeMetrics[0].metrics.length).toBeGreaterThan(0);
  });

  it("preserves correlation without network traffic, and propagates the incoming sampling decision", async () => {
    const post = vi.fn<typeof fetch>();
    const offline = createTelemetry({ env: {}, fetch: post });
    await offline.withSpan("offline", {}, () => expect(injectTraceHeaders(new Headers()).get("traceparent")).toMatch(/^00-.+-01$/));
    await offline.shutdown();
    expect(post).not.toHaveBeenCalled();
    const { telemetry, payload } = collector({ env: { OTEL_TRACES_SAMPLER_ARG: "0" } });
    await telemetry.withSpan("root", {}, (s) => expect(s.traceFlags).toBe(0));
    await telemetry.withSpan("ignored", {}, () => {}, parseTraceparent(incoming.slice(0, -2) + "00"));
    await telemetry.withSpan("exported", {}, () => {}, parseTraceparent(incoming));
    await telemetry.shutdown();
    expect(payload("base/v1/traces").resourceSpans[0].scopeSpans[0].spans).toMatchObject([{ name: "exported" }]);
  });

  it("retries failed batches within a bound, retains the newest spans and flushes periodically", async () => {
    const { telemetry, post } = collector({ maxQueuedSpans: 2, flushIntervalMs: 20 });
    post.mockRejectedValueOnce(new Error("offline"));
    await telemetry.withSpan("first", {}, () => {});
    await telemetry.flush();
    await telemetry.withSpan("second", {}, () => {});
    await telemetry.withSpan("third", {}, () => {});
    await vi.waitFor(() => expect(post.mock.calls.filter(([url]) => String(url).endsWith("/traces"))).toHaveLength(2));
    await telemetry.shutdown();
    const traces = post.mock.calls.filter(([url]) => String(url).endsWith("/traces"));
    expect(JSON.parse(String(traces[1]![1]!.body)).resourceSpans[0].scopeSpans[0].spans).toMatchObject([{ name: "second" }, { name: "third" }]);
  });

  it("drops permanently rejected batches and honors collector Retry-After per signal", async () => {
    const post = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
    const telemetry = createTelemetry({ fetch: post, env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector/traces" } });
    await telemetry.withSpan("invalid", {}, () => {});
    await telemetry.flush();
    await telemetry.withSpan("throttled", {}, () => {});
    await telemetry.flush();
    await telemetry.shutdown();
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(post.mock.calls[1]![1]!.body)).resourceSpans[0].scopeSpans[0].spans).toMatchObject([{ name: "throttled" }]);
  });
});

describe("metrics and store instrumentation", () => {
  it("escapes labels, bounds cardinality and exports cumulative OTLP sums and explicit histogram buckets", async () => {
    const { telemetry, payload } = collector();
    const { metrics } = telemetry;
    metrics.llmCostUsd.inc({ task: 'quote"slash\\newline\n' }, 1.25);
    metrics.sseStreamsActive.add(1);
    metrics.sseStreamsActive.add(-1);
    for (let index = 0; index < 500; index++) metrics.llmTokens.inc({ kind: String(index) });
    metrics.httpRequestDuration.observe({ method: "GET", route: "/" }, 0.004);
    metrics.httpRequestDuration.observe({ method: "GET", route: "/" }, 20);
    const rendered = telemetry.renderPrometheusMetrics();
    expect(rendered).toContain('botyard_llm_cost_usd_total{task="quote\\"slash\\\\newline\\n"} 1.25');
    expect(rendered.match(/^botyard_llm_tokens_total\{/gm)).toHaveLength(256);
    expect(rendered).toContain('botyard_llm_tokens_total{kind="__overflow__"} 245');
    expect(rendered).toContain('# TYPE botyard_http_request_duration_seconds histogram');
    expect(rendered).toContain('botyard_http_request_duration_seconds_bucket{method="GET",route="/",le="+Inf"} 2');
    expect(rendered).toContain('botyard_http_request_duration_seconds_bucket{method="GET",route="/",le="0.005"} 1');
    expect(rendered).toMatch(/^process_resident_memory_bytes [1-9]\d+/m);
    expect(rendered).toMatch(/^nodejs_heap_used_bytes [1-9]\d+/m);
    expect(rendered).toMatch(/^nodejs_eventloop_lag_seconds [\d.]+/m);
    await telemetry.shutdown();
    const data = payload("base/v1/metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    const byName = (name: string) => data.find((m: { name: string }) => m.name === name);
    expect(byName("botyard_llm_cost_usd_total").sum).toMatchObject({ aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asDouble: 1.25 }] });
    expect(byName("botyard_sse_streams_active").gauge.dataPoints[0].asDouble).toBe(0);
    const point = byName("botyard_http_request_duration_seconds").histogram.dataPoints[0];
    expect(point.count).toBe("2");
    expect(point.bucketCounts.length).toBe(point.explicitBounds.length + 1);
    expect(point.bucketCounts[0]).toBe("1");
    expect(point.bucketCounts.at(-1)).toBe("1");
  });

  it("preserves store semantics, streams and errors and selectively exports slow and failed operations", async () => {
    const { telemetry, payload } = collector();
    const store = new MemoryDocumentStore();
    const docs = instrumentDocumentStore(store, telemetry);
    const objects = instrumentObjectStore(new MemoryObjectStore(), telemetry);
    await telemetry.withSpan("request", {}, async () => {
      await docs.put("p", "s", { private: "payload" });
      expect((await docs.get("p", "s"))?.data).toEqual({ private: "payload" });
      await expect(docs.put("p", "s", {}, { condition: "absent" })).rejects.toMatchObject({ code: "condition_failed" });
      await docs.transact("p", [{ type: "check", sk: "s", condition: "exists" }]);
      expect((await docs.query("p")).items).toHaveLength(1);
      expect(await docs.delete("p", "s")).toBe(true);
      vi.spyOn(store, "ping").mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 110)));
      await docs.ping();
      await objects.put("private-key", new Uint8Array([42]));
      expect(await (await objects.get("private-key"))?.bytes()).toEqual(new Uint8Array([42]));
      expect((await objects.head("private-key"))?.size).toBe(1);
      await objects.list("");
      await objects.signedUrl("private-key", { method: "GET", expiresInSeconds: 60 });
      await objects.delete("private-key");
      await objects.ping();
      await objects.close();
      await docs.close();
    });
    const text = telemetry.renderPrometheusMetrics();
    expect(text).toContain('botyard_store_ops_total{store="document",op="put",outcome="error"} 1');
    for (const op of ["put", "get", "head", "list", "signedUrl", "delete", "ping", "close"]) {
      expect(text).toContain(`botyard_store_ops_total{store="object",op="${op}",outcome="ok"} 1`);
    }
    await telemetry.shutdown();
    const spans = payload("base/v1/traces").resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toMatchObject([{ name: "document.put", status: { code: 2 } }, { name: "document.ping" }, { name: "request" }]);
    expect(spans[0].parentSpanId).toBe(spans[2].spanId);
    expect(JSON.stringify(spans) + text).not.toMatch(/private-key|payload/);
  });

  it("runs verbose sampled operations within child spans", async () => {
    const { telemetry, payload } = collector({ traceStore: true });
    const store = new MemoryDocumentStore();
    vi.spyOn(store, "ping").mockImplementation(async () => { expect(currentSpan()?.name).toBe("document.ping"); });
    await telemetry.withSpan("request", {}, () => instrumentDocumentStore(store, telemetry).ping());
    await telemetry.shutdown();
    expect(payload("base/v1/traces").resourceSpans[0].scopeSpans[0].spans).toMatchObject([{ name: "document.ping" }, { name: "request" }]);
  });
});

describe("HTTP instrumentation", () => {
  it("correlates headers, access logs and spans, sanitizes routes, and logs health at debug", async () => {
    const { telemetry, payload } = collector();
    const lines: string[] = [];
    const logger = createLogger({ format: "json", write: (s) => lines.push(s) });
    const app = new Hono();
    app.use("*", observabilityMiddleware({ telemetry, logger }));
    app.onError((_e, c) => c.text("failed", 500));
    app.get("/api/library/download/:key", (c) => {
      updateLogContext({ userId: "alice" });
      return c.json({ headers: Object.fromEntries(injectTraceHeaders(new Headers())) });
    });
    app.get("/api/conversations/:conversationId", () => { throw new Error("failure"); });
    app.get("/api/health", (c) => c.text("ok"));
    const response = await app.request("/api/library/download/hidden-token?hidden=query", {
      headers: { "x-request-id": "req-42", traceparent: incoming, tracestate: "vendor=state" },
    });
    const propagated = (await response.json()).headers;
    expect(propagated.traceparent).toBe(response.headers.get("traceparent"));
    expect(propagated.tracestate).toBe("vendor=state");
    expect(response.headers.get("x-request-id")).toBe("req-42");
    expect(response.headers.get("server-timing")).toMatch(/total;dur=\d+/);
    expect(parseTraceparent(propagated.traceparent)?.traceId).toBe(parseTraceparent(incoming)?.traceId);
    expect(parseTraceparent(propagated.traceparent)?.spanId).not.toBe(parseTraceparent(incoming)?.spanId);
    expect(JSON.parse(lines[0]!)).toMatchObject({ userId: "alice", requestId: "req-42", spanId: parseTraceparent(propagated.traceparent)?.spanId, route: "/api/library/download/:token", status: 200 });
    const failed = await app.request("/api/conversations/conv_hidden", { headers: { "x-request-id": "invalid id" } });
    expect(failed.status).toBe(500);
    expect(failed.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(lines[1]!)).toMatchObject({ level: "error", route: "/api/conversations/:id" });
    await app.request("/api/health");
    await app.request("/unknown-hidden-path");
    expect(lines).toHaveLength(3);
    const rendered = telemetry.renderPrometheusMetrics();
    expect(rendered).toContain('botyard_http_requests_total{method="GET",route="/api/conversations/:id",status_class="5xx"} 1');
    expect(rendered).toContain('route="/api/health",status_class="2xx"');
    await telemetry.shutdown();
    const spans = payload("base/v1/traces").resourceSpans[0].scopeSpans[0].spans;
    expect(spans[0]).toMatchObject({ parentSpanId: parseTraceparent(incoming)?.spanId, traceState: "vendor=state", kind: 2 });
    expect(JSON.stringify(spans) + lines.join("") + rendered).not.toContain("hidden");
  });

  it("serves an internal scrape and liveness endpoint and releases its listener", async () => {
    const telemetry = createTelemetry({ env: {} });
    const listener = await startMetricsServer({ port: 0, host: "127.0.0.1", telemetry });
    const url = "http://127.0.0.1:" + listener!.port;
    try {
      const res = await fetch(url + "/metrics");
      expect(res.headers.get("content-type")).toContain("version=0.0.4");
      expect(await res.text()).toContain("# TYPE botyard_http_requests_total counter");
      expect(await (await fetch(url + "/healthz")).text()).toBe("ok\n");
      expect((await fetch(url + "/other")).status).toBe(404);
      expect((await fetch(url + "/metrics", { method: "POST" })).status).toBe(404);
    } finally {
      await listener!.close();
      await telemetry.shutdown();
    }
    await expect(fetch(url + "/healthz")).rejects.toThrow();
  });
});
