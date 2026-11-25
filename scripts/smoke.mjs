#!/usr/bin/env node
// End-to-end smoke test for a running Botyard server. Plain Node (>= 22), no dependencies.
//
//   node scripts/smoke.mjs <baseUrl> [--token T] [--state state.json]
//       Drives the main product paths. With --state, writes the ids it created
//       so a later run can check they survived a restart.
//   node scripts/smoke.mjs <baseUrl> [--token T] --check state.json
//       Persistence check after a restart: everything from the earlier run is
//       still there and the bot's computer boots with the file written before.
//
// Prints one line per step; exits 1 with the reason on the first failure.
import { createHmac, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const token = flag("--token") ?? process.env.BOTYARD_API_TOKEN;
const stateFile = flag("--state");
const checkFile = flag("--check");
const base = (args[0] ?? process.env.BOTYARD_URL ?? "").replace(/\/+$/, "");
if (!base) {
  console.error("Usage: node scripts/smoke.mjs <baseUrl> [--token T] [--state file | --check file]");
  process.exit(2);
}

class SmokeError extends Error {}
const fail = (message) => {
  throw new SmokeError(message);
};
const check = (condition, message) => condition || fail(message);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const brief = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 400 ? text.slice(0, 400) + "…" : text;
};

async function request(method, path, body, { expect = [200, 201], headers = {}, raw = false } = {}) {
  const init = { method, headers: { ...headers } };
  if (token && path.startsWith("/api/")) init.headers.authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers["content-type"] ??= "application/json";
  }
  let res;
  try {
    res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(180_000) });
  } catch (error) {
    fail(`${method} ${path} could not reach the server: ${error.cause?.message ?? error.message}`);
  }
  if (raw) return res;
  const text = await res.text();
  if (!expect.includes(res.status)) fail(`${method} ${path} answered ${res.status}, expected ${expect.join(" or ")}: ${brief(text)}`);
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    fail(`${method} ${path} did not return JSON: ${brief(text)}`);
  }
  return { status: res.status, headers: res.headers, json };
}
const api = {
  get: async (path, options) => (await request("GET", path, undefined, options)).json,
  post: async (path, body, options) => (await request("POST", path, body ?? {}, options)).json,
  put: async (path, body, options) => (await request("PUT", path, body, options)).json,
};

async function until(what, fn, { timeoutMs = 120_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last.done) return last.value;
    if (Date.now() > deadline) fail(`Timed out after ${timeoutMs / 1000}s waiting for ${what}. Last seen: ${brief(last.seen ?? last.value)}`);
    await sleep(intervalMs);
  }
}

/** Sends one chat message and reads the streamed UI message chunks. */
async function chat(conversationId, text) {
  let res;
  let body;
  // The server releases a conversation just after the previous stream ends; PROTOCOL.md tells clients to retry a 409.
  for (let attempt = 0; ; attempt++) {
    res = await request("POST", "/api/chat", {
      id: conversationId,
      message: { id: randomUUID(), role: "user", parts: [{ type: "text", text }] },
    }, { raw: true });
    body = await res.text();
    if (res.status !== 409 || !body.includes("turn_in_progress") || attempt >= 50) break;
    await sleep(200);
  }
  if (res.status !== 200) fail(`POST /api/chat answered ${res.status}: ${brief(body)}`);
  check(res.headers.get("x-vercel-ai-ui-message-stream") === "v1", "POST /api/chat did not answer with a UI message stream.");
  const chunks = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      chunks.push(JSON.parse(data));
    } catch {
      fail(`The chat stream carried a line that is not JSON: ${brief(data)}`);
    }
  }
  const error = chunks.find((c) => c.type === "error");
  if (error) fail(`The chat stream reported an error: ${error.errorText}`);
  const start = chunks.find((c) => c.type === "start");
  check(start?.messageId, `The chat stream has no start chunk: ${brief(chunks.slice(0, 5))}`);
  check(chunks.at(-1)?.type === "finish", `The chat stream did not finish: ${brief(chunks.slice(-3))}`);
  const reply = chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
  const metadata = Object.assign({}, ...chunks.filter((c) => c.messageMetadata).map((c) => c.messageMetadata));
  return { chunks, reply, messageId: start.messageId, metadata };
}

let stepNo = 0;
async function step(name, fn) {
  stepNo++;
  const started = Date.now();
  try {
    const detail = await fn();
    console.log(`ok   ${String(stepNo).padStart(2)} ${name}${detail ? ` — ${detail}` : ""} (${Date.now() - started} ms)`);
  } catch (error) {
    console.log(`FAIL ${String(stepNo).padStart(2)} ${name} (${Date.now() - started} ms)`);
    console.error(`\n${error instanceof SmokeError ? error.message : error.stack ?? error}`);
    process.exit(1);
  }
}

async function smoke() {
  const run = Date.now().toString(36);
  const state = { base, run };

  await step("health", async () => {
    const health = await api.get("/api/health");
    check(health.ok === true, `Health is not ok: ${brief(health)}`);
    for (const module of ["bots", "chat", "coordinator", "routines", "webhooks", "marketplace", "queue"]) {
      check(health.modules.includes(module), `The ${module} module is not running: ${brief(health.modules)}`);
    }
    return `${health.storage.documents} + ${health.storage.objects}`;
  });

  await step("list seeded bots", async () => {
    const { items } = await api.get("/api/bots");
    check(items.length >= 1, "No bots are listed; the demo team should be seeded on first start.");
    return items.map((b) => b.name).join(", ");
  });

  let bot;
  await step("create a provider and a bot with primary + fallback routing", async () => {
    // Nothing listens on port 9, so the primary fails before streaming and the demo fallback answers.
    const provider = await api.post("/api/providers", { name: `Smoke ${run}`, kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "smoke-not-a-real-key" });
    check(provider.id && provider.hasApiKey === true && !("apiKey" in provider) && !("apiKeyEnc" in provider), `Provider view is wrong: ${brief(provider)}`);
    const routing = { primary: { provider: provider.id, model: "smoke-model" }, fallbacks: [{ provider: "prv_demo", model: "demo" }] };
    bot = await api.post("/api/bots", { name: `Smoke${run}`.slice(0, 40), role: "Smoke test", routing, computer: { enabled: true, memoryMiB: 256 } });
    const read = await api.get(`/api/bots/${bot.id}`);
    check(read.routing.primary.provider === provider.id && read.routing.fallbacks[0]?.provider === "prv_demo", `Routing did not round-trip: ${brief(read.routing)}`);
    state.providerId = provider.id;
    state.botId = bot.id;
    return `${bot.name} (${bot.id})`;
  });

  let conversation;
  await step("chat over POST /api/chat (primary fails, fallback answers)", async () => {
    conversation = await api.post("/api/conversations", { kind: "direct", botIds: [bot.id] });
    const { reply, metadata } = await chat(conversation.id, "Hello from the smoke test.");
    check(reply.includes(bot.name), `The reply does not come from ${bot.name}: ${brief(reply)}`);
    check(metadata.fellBack === true, `Expected the fallback model to answer: ${brief(metadata)}`);
    state.conversationId = conversation.id;
    return `${reply.length} chars, fellBack=${metadata.fellBack}, model=${metadata.model}`;
  });

  const marker = `smoke-${run}-${randomUUID().slice(0, 8)}`;
  await step("chat turn runs a command on the bot's computer", async () => {
    const { chunks, reply } = await chat(conversation.id, `Please run \`echo ${marker} > smoke.txt; cat smoke.txt\``);
    const output = chunks.find((c) => c.type === "tool-output-available");
    check(output, `No tool output in the stream: ${brief(chunks.map((c) => c.type))}`);
    check(output.output?.exitCode === 0 && String(output.output?.stdout).includes(marker), `The command output is wrong: ${brief(output.output)}`);
    check(reply.includes(marker), `The reply does not show the output: ${brief(reply)}`);
    state.marker = marker;
    return `stdout "${output.output.stdout.trim()}"`;
  });

  await step("read the messages back", async () => {
    const { items } = await api.get(`/api/conversations/${conversation.id}/messages?limit=50`);
    check(items.length === 4, `Expected 4 stored messages, got ${items.length}.`);
    check(items.map((m) => m.role).join(",") === "user,assistant,user,assistant", `Unexpected roles: ${items.map((m) => m.role)}`);
    const exec = items[3].parts.find((p) => p.type === "tool-computer_exec");
    check(exec?.state === "output-available" && String(exec.output?.stdout).includes(marker), `The stored tool part is wrong: ${brief(exec)}`);
    check(items[1].meta?.fellBack === true, `The stored answer lost its routing metadata: ${brief(items[1].meta)}`);
    return `${items.length} messages`;
  });

  await step("computer is running and its lease was released", async () => {
    const computer = await until("the computer to have no lease", async () => {
      const { items } = await api.get("/api/computers");
      const found = items.find((c) => c.botId === bot.id);
      return { done: Boolean(found && ["idle", "ready"].includes(found.state) && found.leases.length === 0), value: found };
    }, { timeoutMs: 20_000 });
    state.computerId = computer.id;
    return `${computer.id} ${computer.state} on ${computer.provider}, ${computer.leases.length} leases`;
  });

  let routine;
  await step("create a routine and run it by hand", async () => {
    routine = await api.post("/api/routines", { name: `Smoke routine ${run}`, botId: bot.id, prompt: "Summarise the event {{payload.id}} in one line.", trigger: { type: "manual" } });
    const queued = await api.post(`/api/routines/${routine.id}/run`, {}, { expect: [200, 201, 202] });
    const finished = await until("the manual routine run to succeed", async () => {
      const { items } = await api.get(`/api/routines/${routine.id}/runs`);
      const found = items.find((r) => r.id === queued.id);
      if (found?.status === "failed") fail(`The routine run failed: ${found.error}`);
      return { done: found?.status === "succeeded", value: found };
    });
    state.routineId = routine.id;
    return `run ${finished.id} ${finished.status}`;
  });

  await step("signed webhook delivered twice runs the routine once", async () => {
    const secret = `smoke-secret-${randomUUID()}`;
    const endpoint = await api.post("/api/webhooks", { name: `Smoke hook ${run}`, signature: { scheme: "github" }, secret, target: { type: "routine", routineId: routine.id } });
    const before = (await api.get(`/api/routines/${routine.id}/runs`)).items.length;
    const body = JSON.stringify({ id: `evt-${run}`, action: "opened" });
    const headers = {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": randomUUID(),
      "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    };
    const first = await request("POST", `/hooks/${endpoint.id}`, body, { headers, expect: [202] });
    check(first.json.status === "accepted", `First delivery: ${brief(first.json)}`);
    const second = await request("POST", `/hooks/${endpoint.id}`, body, { headers, expect: [200] });
    check(second.json.status === "duplicate" && second.headers.get("idempotent-replayed") === "true", `Replay was not recognised: ${brief(second.json)}`);
    check(second.json.deliveryId === first.json.deliveryId, "The replay points at a different delivery.");
    const bad = await request("POST", `/hooks/${endpoint.id}`, body, { headers: { ...headers, "x-hub-signature-256": "sha256=" + "0".repeat(64) }, expect: [401] });
    check(bad.status === 401, "A bad signature was accepted.");
    const delivery = await until("the webhook delivery to be processed", async () => {
      const d = await api.get(`/api/webhooks/${endpoint.id}/deliveries/${first.json.deliveryId}`);
      if (d.status === "failed") fail(`The delivery failed: ${d.error}`);
      return { done: d.status === "processed", value: d };
    });
    const runs = (await api.get(`/api/routines/${routine.id}/runs`)).items;
    check(runs.length === before + 1, `Expected exactly one new routine run, got ${runs.length - before}.`);
    check(runs[0].trigger === "webhook" && runs[0].status === "succeeded", `The webhook run is wrong: ${brief(runs[0])}`);
    state.endpointId = endpoint.id;
    state.deliveryId = delivery.id;
    return `delivery ${delivery.id} processed, run ${runs[0].id}`;
  });

  await step("install a marketplace skill on the bot", async () => {
    const { items } = await api.get("/api/marketplace/items?type=skill");
    check(items.length > 0, "The marketplace lists no skills.");
    const skill = items[0];
    await api.put(`/api/installs/${encodeURIComponent(skill.id)}`, { botIds: [bot.id] });
    const capabilities = await api.get(`/api/bots/${bot.id}/capabilities`);
    check(capabilities.skills.some((s) => s.itemId === skill.id), `The skill is not among the bot's capabilities: ${brief(capabilities)}`);
    state.skillId = skill.id;
    return skill.id;
  });

  await step("storage test endpoint", async () => {
    const result = await api.post("/api/settings/storage/test");
    check(result.documents.ok && result.objects.ok, `Storage test failed: ${brief(result)}`);
    return `documents ${result.documents.latencyMs} ms, objects ${result.objects.latencyMs} ms`;
  });

  if (stateFile) await writeFile(stateFile, JSON.stringify(state, null, 2));
  console.log(`\nSmoke test passed against ${base}${stateFile ? ` (state in ${stateFile})` : ""}.`);
}

async function persistence(file) {
  const state = JSON.parse(await readFile(file, "utf8"));
  await step("health after restart", async () => {
    const health = await api.get("/api/health");
    check(health.ok === true, `Health is not ok: ${brief(health)}`);
    return `${health.storage.documents} + ${health.storage.objects}`;
  });
  await step("bot and provider survived", async () => {
    const bot = await api.get(`/api/bots/${state.botId}`);
    check(bot.routing.primary.provider === state.providerId, "The bot's routing changed.");
    const { items } = await api.get("/api/providers");
    check(items.some((p) => p.id === state.providerId && p.hasApiKey), "The provider or its key is gone.");
    return bot.name;
  });
  await step("conversation and messages survived", async () => {
    await api.get(`/api/conversations/${state.conversationId}`);
    const { items } = await api.get(`/api/conversations/${state.conversationId}/messages?limit=50`);
    check(items.length === 4, `Expected 4 messages, got ${items.length}.`);
    check(JSON.stringify(items[3].parts).includes(state.marker), "The command output is no longer in the stored answer.");
    return `${items.length} messages`;
  });
  await step("routine and its runs survived", async () => {
    const routine = await api.get(`/api/routines/${state.routineId}`);
    const { items } = await api.get(`/api/routines/${state.routineId}/runs`);
    check(items.length === 2 && items.every((r) => r.status === "succeeded"), `Expected 2 succeeded runs: ${brief(items.map((r) => r.status))}`);
    return `${routine.name}, ${items.length} runs`;
  });
  await step("webhook endpoint and delivery survived", async () => {
    const d = await api.get(`/api/webhooks/${state.endpointId}/deliveries/${state.deliveryId}`);
    check(d.status === "processed" && d.duplicateCount === 1, `Delivery: ${brief(d)}`);
    return `${d.id} processed, ${d.duplicateCount} duplicate`;
  });
  await step("install survived", async () => {
    const { items } = await api.get("/api/installs");
    check(items.some((i) => i.itemId === state.skillId), "The skill install is gone.");
    const capabilities = await api.get(`/api/bots/${state.botId}/capabilities`);
    check(capabilities.skills.some((s) => s.itemId === state.skillId), "The bot no longer has the skill.");
    return state.skillId;
  });
  await step("computer boots again with the file written before the restart", async () => {
    const before = await api.get(`/api/computers/${state.computerId}`);
    check(["stopped", "failed"].includes(before.state) || before.state === "idle", `Unexpected state after restart: ${before.state}`);
    const result = await api.post(`/api/computers/${state.computerId}/exec`, { command: "cat smoke.txt", timeoutMs: 30_000 });
    check(result.exitCode === 0 && result.stdout.includes(state.marker), `The file is gone or different: ${brief(result)}`);
    const after = await api.get(`/api/computers/${state.computerId}`);
    const { items: events } = await api.get(`/api/computers/events?computerId=${state.computerId}&limit=20`);
    const restored = events.some((e) => e.type === "restored");
    return `was ${before.state}, now ${after.state}; ${restored ? "disk restored from snapshot" : "local disk reused"}; stdout "${result.stdout.trim()}"`;
  });
  console.log(`\nPersistence check passed against ${base}.`);
}

await (checkFile ? persistence(checkFile) : smoke());
