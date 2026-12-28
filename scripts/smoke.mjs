#!/usr/bin/env node
// End-to-end smoke test for a running Botyard server. Plain Node (>= 22), no dependencies.
//
//   node scripts/smoke.mjs <baseUrl> [--token T] [--state state.json]
//       Drives the main product paths. With --state, writes the ids it created
//       so a later run can check they survived a restart.
//   node scripts/smoke.mjs <baseUrl> [--token T] --check state.json [--expect-restore]
//       Persistence check after a restart: everything from the earlier run is
//       still there and the bot's computer boots with the file written before.
//       --expect-restore: the computer's local disk was deleted, so it must have
//       been restored from its snapshot since the earlier run (not reused).
//   node scripts/smoke.mjs <baseUrl> --auth-only
//       Only the sign-in and member checks, on the first bot (one on the demo
//       model is made when the workspace has none).
//
// Works on a brand-new workspace: it makes its own provider and bot. Needs the
// demo model provider, which the server creates on first start unless
// BOTYARD_SEED=off.
//
// Signs in as the admin from BOTYARD_ADMIN_EMAIL + BOTYARD_ADMIN_PASSWORD (the
// same variables that create the first admin on the server). Without them it
// falls back to the service token (--token or BOTYARD_API_TOKEN).
//
// Prints one line per step; exits 1 with the reason on the first failure.
import { createHmac, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const serviceToken = flag("--token") ?? process.env.BOTYARD_API_TOKEN;
const stateFile = flag("--state");
const checkFile = flag("--check");
const takeSwitch = (name) => (args.includes(name) ? (args.splice(args.indexOf(name), 1), true) : false);
const authOnly = takeSwitch("--auth-only");
const expectRestore = takeSwitch("--expect-restore");
const adminEmail = process.env.BOTYARD_ADMIN_EMAIL;
const adminPassword = process.env.BOTYARD_ADMIN_PASSWORD;
/** Bearer used by default: the admin's session once signed in. */
let token = serviceToken;
const base = (args[0] ?? process.env.BOTYARD_URL ?? "").replace(/\/+$/, "");
const usage = "Usage: node scripts/smoke.mjs <baseUrl> [--token T] [--state file | --check file [--expect-restore] | --auth-only]";
// Anything left over (a misspelt flag, or brackets copied from the usage line) would otherwise be ignored silently.
const unknown = args.slice(base && args.length ? 1 : 0);
if (!base || !/^https?:\/\//.test(base) || unknown.length) {
  console.error(unknown.length ? `Unexpected argument ${JSON.stringify(unknown[0])}.\n${usage}` : !base ? usage : `The base URL must start with http:// or https://, not ${JSON.stringify(base)}.\n${usage}`);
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

async function request(method, path, body, { expect = [200, 201], headers = {}, raw = false, as = token } = {}) {
  const init = { method, headers: { ...headers } };
  if (as && path.startsWith("/api/")) init.headers.authorization = `Bearer ${as}`;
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

/** The key-less demo model every workspace gets on first start (unless BOTYARD_SEED=off). */
/** A bot made without instructions would answer by setting itself up (`setup.state: "pending"`). */
const INSTRUCTIONS = "Answer the smoke test.";
const DEMO_MODEL = { provider: "prv_demo", model: "demo" };

/** Keys a member must never see anywhere in a bot, message or stream chunk. */
const MODEL_KEYS = new Set(["routing", "modelPolicyId", "pinnedTier", "provider", "model", "fellBack", "inputTokens", "cacheReadTokens", "outputTokens", "routingId", "usage", "instructions"]);
function modelKeysIn(value, path = "$", found = []) {
  if (Array.isArray(value)) value.forEach((item, i) => modelKeysIn(item, `${path}[${i}]`, found));
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (MODEL_KEYS.has(key)) found.push(`${path}.${key}`);
      modelKeysIn(inner, `${path}.${key}`, found);
    }
  }
  return found;
}

/** A real 48x32 PNG, for the profile picture checks. */
const PICTURE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAgAQMAAABuGmlfAAAAA1BMVEW0PCgja7oTAAAADElEQVQI12NgGN4AAADgAAGGIOGuAAAAAElFTkSuQmCC", "base64");
async function pictureAt(path, as) {
  const res = await fetch(base + path, { headers: { authorization: `Bearer ${as}` }, signal: AbortSignal.timeout(30_000) });
  return { status: res.status, type: res.headers.get("content-type"), bytes: Buffer.from(await res.arrayBuffer()) };
}

async function signIn(email, password) {
  const { json } = await request("POST", "/api/auth/login", { email, password }, { as: null });
  check(json?.token && json.user?.email === email.toLowerCase(), `Sign-in returned no token: ${brief(json)}`);
  return json;
}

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
async function chat(conversationId, text, as = token) {
  let res;
  let body;
  // One request, one streamed turn: `whenBusy: "refuse"` asks for a 409 instead of joining a turn that is
  // still running (PROTOCOL.md §15). The server releases a conversation just after the previous stream ends.
  for (let attempt = 0; ; attempt++) {
    res = await request("POST", "/api/chat", {
      id: conversationId,
      message: { id: randomUUID(), role: "user", parts: [{ type: "text", text }] },
      whenBusy: "refuse",
    }, { raw: true, as });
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
/**
 * The usage totals of yesterday and today (UTC) equal the sum of the stored
 * routing decisions of those days. Calls are recorded in the background, so
 * this waits for the two to agree.
 */
async function usageMatchesCalls() {
  const DAY = 86_400_000;
  const since = (Math.floor(Date.now() / DAY) - 1) * DAY;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const fields = ["requests", "inputTokens", "cacheReadTokens", "outputTokens", "costUsd"];
  return until("usage totals to equal the stored calls", async () => {
    const calls = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
    const people = new Set();
    for (let cursor; ; ) {
      const page = await api.get(`/api/routing/decisions?limit=100&since=${since}${cursor ? `&cursor=${cursor}` : ""}`);
      for (const d of page.items) {
        calls.requests++;
        for (const field of fields.slice(1)) calls[field] += d[field] ?? 0;
        people.add(d.userId ?? d.ownerId ?? null);
      }
      if (!(cursor = page.cursor)) break;
    }
    const report = await api.get(`/api/usage?from=${day(since)}&to=${day(since + DAY)}&bucket=all&by=user`);
    const usage = Object.fromEntries(fields.map((field) => [field, report.rows.reduce((sum, row) => sum + row[field], 0)]));
    const same = fields.every((field) => Math.abs(usage[field] - calls[field]) < 1e-6) && report.rows.length === people.size && report.rows.every((row) => people.has(row.userId));
    return {
      done: same && calls.requests > 0,
      value: `${calls.requests} calls counted for ${people.size} people (or nobody), ${calls.inputTokens} tokens in, ${calls.outputTokens} out, $${calls.costUsd.toFixed(6)}`,
      seen: { usage, calls, people: [...people] },
    };
  }, { timeoutMs: 30_000 });
}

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

async function signInAdmin() {
  await step("anonymous callers get a terse health and no data", async () => {
    const health = await api.get("/api/health", { as: null });
    check(JSON.stringify(Object.keys(health).sort()) === '["ok","version"]', `Anonymous health says too much: ${brief(health)}`);
    await request("GET", "/api/bots", undefined, { as: null, expect: [401] });
    await request("GET", "/api/bots?token=" + encodeURIComponent(serviceToken ?? "x"), undefined, { as: null, expect: [401] });
    const config = await api.get("/api/auth/config", { as: null });
    return `config ${brief(config)}`;
  });
  if (!adminEmail || !adminPassword) {
    check(serviceToken, "Set BOTYARD_ADMIN_EMAIL and BOTYARD_ADMIN_PASSWORD (or pass --token) so the smoke test can sign in.");
    console.log("     (no admin credentials: using the service token)");
    return;
  }
  await step("sign in as the admin", async () => {
    const result = await signIn(adminEmail, adminPassword);
    check(result.user.role === "admin", `${adminEmail} is not an admin: ${brief(result.user)}`);
    token = result.token;
    const me = await api.get("/api/auth/me");
    check(me.email === adminEmail.toLowerCase() && !("passwordHash" in me), `GET /api/auth/me is wrong: ${brief(me)}`);
    return `${me.email}, session until ${new Date(result.expiresAt).toISOString()}`;
  });
}

/** A member account uses the product and never sees which models answer. */
async function memberSteps(run, botId, adminConversationId, state, computerId) {
  const email = `member-${run}@smoke.botyard.test`;
  const password = `smoke-${randomUUID()}`;
  let member;
  await step("create a member account", async () => {
    const user = await api.post("/api/users", { email, name: `Smoke member ${run}`, role: "member", password });
    check(user.role === "member" && user.hasPassword === true && !("passwordHash" in user), `Unexpected user view: ${brief(user)}`);
    member = await signIn(email, password);
    if (state) Object.assign(state, { memberEmail: email, memberPassword: password });
    return user.id;
  });
  const as = member.token;
  await step("member lists bots without model or provider fields", async () => {
    const { items } = await api.get("/api/bots", { as });
    check(items.some((b) => b.id === botId), "The member does not see the bot.");
    const found = modelKeysIn(items);
    check(found.length === 0, `The member's bot list carries model fields: ${found.slice(0, 5).join(", ")}`);
    const one = await api.get(`/api/bots/${botId}`, { as });
    check(modelKeysIn(one).length === 0, `GET /api/bots/:id carries model fields for a member: ${brief(one)}`);
    return `${items.length} bots`;
  });
  let conversation;
  await step("member chats with a bot", async () => {
    conversation = await api.post("/api/conversations", { kind: "direct", botIds: [botId] }, { as });
    const { reply, chunks } = await chat(conversation.id, "Hello from a member.", as);
    check(reply.length > 0, "The member got an empty reply.");
    const found = modelKeysIn(chunks.filter((c) => c.messageMetadata).map((c) => c.messageMetadata));
    check(found.length === 0, `The member's chat stream carries model metadata: ${found.join(", ")}`);
    return `${reply.length} chars`;
  });
  await step("a message sent while the bot answers joins its turn, with no model fields", async () => {
    const send = (text) => request("POST", "/api/chat", { id: conversation.id, message: { id: randomUUID(), role: "user", parts: [{ type: "text", text }] } }, { raw: true, as });
    // The response starts when the turn has; the second message then finds the bot answering.
    const first = await send("Tell me what you can do, in a few sentences.");
    const second = await send("And keep it short.");
    const accepted = await second.text();
    const stream = await first.text();
    check(second.status === 202, `A message sent during a turn answered ${second.status}, expected 202: ${brief(accepted)}`);
    const waiting = JSON.parse(accepted).waiting;
    check(waiting?.id && waiting.role === "user", `The 202 carries no waiting message: ${brief(accepted)}`);
    check(modelKeysIn(waiting).length === 0 && !/"email"/.test(accepted), `The member's 202 carries more than the message: ${brief(accepted)}`);
    const steered = stream.includes('"steering-message"');
    const items = await until("the message to be read and answered", async () => {
      const page = await api.get(`/api/conversations/${conversation.id}/messages?limit=50`, { as });
      const at = page.items.findIndex((m) => m.role === "user" && m.parts.some((p) => p.text === "And keep it short."));
      return { done: !page.waiting && at >= 0 && page.items.slice(at + 1).some((m) => m.role === "assistant"), value: page.items, seen: page };
    }, { timeoutMs: 60_000 });
    check(items.filter((m) => m.parts.some((p) => p.text === "And keep it short.")).length === 1, "The message was stored more than once.");
    check(!JSON.stringify(items).includes("steering-message"), "A stored message contains a steering part.");
    return steered ? "read at the bot's next step, in the same stream" : "answered in the next turn";
  });
  await step("member's messages carry no model or provider fields", async () => {
    const { items } = await api.get(`/api/conversations/${conversation.id}/messages?limit=50`, { as });
    check(items.length >= 2, `Expected the member's messages, got ${items.length}.`);
    const found = modelKeysIn(items.map((m) => m.meta ?? {}));
    check(found.length === 0, `The member's messages carry model metadata: ${found.join(", ")}`);
    return `${items.length} messages`;
  });
  await step("member gets 403 on providers, model profiles, users and settings", async () => {
    const paths = ["/api/providers", "/api/models/profiles", "/api/models/policies", "/api/routing/decisions", "/api/users", "/api/settings", "/api/usage", `/api/usage/subjects/bot/${botId}`];
    for (const path of paths) {
      const { json } = await request("GET", path, undefined, { as, expect: [403] });
      check(json?.error?.code === "forbidden", `${path} answered ${brief(json)}`);
    }
    return `${paths.length} routes refused`;
  });
  if (computerId) {
    await step("member sees computers without lease holders or hosts, and cannot force-stop another's bot", async () => {
      const { items } = await api.get("/api/computers", { as });
      const mine = items.find((c) => c.id === computerId);
      check(mine, "The member does not see the bot's computer.");
      check(items.every((c) => !("hostId" in c) && c.leases.every((l) => l.holder === "in-use")), `The member sees lease holders or hosts: ${brief(items)}`);
      const { items: events } = await api.get(`/api/computers/events?computerId=${computerId}&limit=50`, { as });
      check(!JSON.stringify(events).includes("chat:"), `Computer events carry conversation ids for a member: ${brief(events)}`);
      const forced = await request("POST", `/api/computers/${computerId}/stop`, { force: true }, { as, expect: [403] });
      check(forced.json?.error?.code === "not_owner", `Force-stop answered ${brief(forced.json)}`);
      return `${items.length} computers, force-stop refused`;
    });
  }
  if (adminConversationId) {
    await step("member cannot open the admin's conversation", async () => {
      await request("GET", `/api/conversations/${adminConversationId}/messages`, undefined, { as, expect: [404] });
      return "404";
    });
  }
  await step("member sets a profile picture that only they and admins can read", async () => {
    const put = await fetch(base + "/api/auth/me/picture", {
      method: "PUT", headers: { authorization: `Bearer ${as}`, "content-type": "application/octet-stream" }, body: PICTURE, signal: AbortSignal.timeout(30_000),
    });
    const saved = await put.json();
    check(put.status === 200 && saved.picture?.contentType === "image/png" && saved.picture.width === 48, `PUT /api/auth/me/picture answered ${put.status}: ${brief(saved)}`);
    const own = await pictureAt("/api/auth/me/picture", as);
    check(own.status === 200 && own.type === "image/png" && own.bytes.equals(PICTURE), `The member read back something else: ${own.status} ${own.type}, ${own.bytes.length} bytes.`);
    const admin = await pictureAt(`/api/users/${saved.id}/picture`, token);
    check(admin.status === 200 && admin.bytes.equals(PICTURE), `The admin could not read the member's picture: ${admin.status}.`);
    check((await pictureAt(`/api/users/${saved.id}/picture`, as)).status === 403, "A member could use the admin route for pictures.");
    const html = await fetch(base + "/api/auth/me/picture", { method: "PUT", headers: { authorization: `Bearer ${as}`, "content-type": "image/png" }, body: "<svg/>" });
    check(html.status === 400, `A file that is not a picture was accepted (${html.status}).`);
    return `${PICTURE.length} bytes, ${saved.picture.width}x${saved.picture.height}`;
  });
  await step("member signs out", async () => {
    await api.post("/api/auth/logout", {}, { as });
    await request("GET", "/api/auth/me", undefined, { as, expect: [401] });
    return "session ended";
  });
  await step("member signs out everywhere", async () => {
    const one = (await signIn(email, password)).token;
    const two = (await signIn(email, password)).token;
    await api.post("/api/auth/logout-all", {}, { as: one });
    await request("GET", "/api/auth/me", undefined, { as: one, expect: [401] });
    await request("GET", "/api/auth/me", undefined, { as: two, expect: [401] });
    return "both sessions ended";
  });
}

async function authSmoke() {
  const run = Date.now().toString(36);
  await signInAdmin();
  let botId;
  let conversationId;
  await step("admin chats with a bot (made on the demo model if there is none)", async () => {
    const { items } = await api.get("/api/bots");
    let bot = items.find((b) => !b.archived);
    // A fresh workspace has no bots unless it was seeded; make one so the member checks have something to use.
    bot ??= await api.post("/api/bots", { name: `Smoke${run}`.slice(0, 40), role: "Smoke test", instructions: INSTRUCTIONS, routing: { primary: DEMO_MODEL, fallbacks: [] } });
    botId = bot.id;
    conversationId = (await api.post("/api/conversations", { kind: "direct", botIds: [botId] })).id;
    const { reply } = await chat(conversationId, "Hello from the admin.");
    return `${bot.name}${items.includes(bot) ? "" : " (created)"}: ${reply.length} chars`;
  });
  await memberSteps(run, botId, conversationId);
  console.log(`\nAuth smoke test passed against ${base}.`);
}

async function smoke() {
  const run = Date.now().toString(36);
  const state = { base, run };
  await signInAdmin();

  await step("health, with security headers", async () => {
    const res = await request("GET", "/api/health");
    for (const [name, value] of [["x-content-type-options", "nosniff"], ["referrer-policy", "no-referrer"], ["cache-control", "no-store"]]) {
      check(res.headers.get(name) === value, `${name} is ${res.headers.get(name)}, expected ${value}.`);
    }
    const health = res.json;
    check(health.ok === true, `Health is not ok: ${brief(health)}`);
    for (const module of ["bots", "chat", "coordinator", "routines", "webhooks", "marketplace", "queue"]) {
      check(health.modules.includes(module), `The ${module} module is not running: ${brief(health.modules)}`);
    }
    return `${health.storage.documents} + ${health.storage.objects}`;
  });

  await step("list bots (none yet is fine: this run makes its own)", async () => {
    const { items } = await api.get("/api/bots");
    check(Array.isArray(items), `GET /api/bots returned no list: ${brief(items)}`);
    return items.length ? items.map((b) => b.name).join(", ") : "no bots yet";
  });

  let bot;
  await step("create a provider and a bot with primary + fallback routing", async () => {
    // Nothing listens on port 9, so the primary fails before streaming and the demo fallback answers.
    const provider = await api.post("/api/providers", { name: `Smoke ${run}`, kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "smoke-not-a-real-key" });
    check(provider.id && provider.hasApiKey === true && !("apiKey" in provider) && !("apiKeyEnc" in provider), `Provider view is wrong: ${brief(provider)}`);
    const routing = { primary: { provider: provider.id, model: "smoke-model" }, fallbacks: [DEMO_MODEL] };
    bot = await api.post("/api/bots", { name: `Smoke${run}`.slice(0, 40), role: "Smoke test", instructions: INSTRUCTIONS, routing, computer: { enabled: true, memoryMiB: 256 } });
    const read = await api.get(`/api/bots/${bot.id}`);
    check(read.routing.primary.provider === provider.id && read.routing.fallbacks[0]?.provider === DEMO_MODEL.provider, `Routing did not round-trip: ${brief(read.routing)}`);
    state.providerId = provider.id;
    state.botId = bot.id;
    return `${bot.name} (${bot.id})`;
  });

  let conversation;
  // When the workspace's default model policy routes chat to models, they answer and the bot's pinned routing
  // is the last resort. A fresh workspace's default policy ("Standard") routes no models until a real provider
  // is added, so the pinned routing is used as written: the failing primary first, then the demo fallback.
  let policyDecides = false;
  await step("chat over POST /api/chat (policy, or primary fails and fallback answers)", async () => {
    const policies = await request("GET", "/api/models/policies", undefined, { expect: [200, 404] });
    // A chat turn resolves the "chat" (or "tool-use") task; either falls back to "chat" when it has no entry.
    const routes = (policy) => ["chat", "tool-use"].some((task) => Object.values(policy.tasks?.[task] ?? policy.tasks?.chat ?? {}).some((ids) => ids.length > 0));
    policyDecides = policies.status === 200 && policies.json.items.some((p) => p.isDefault && routes(p));
    conversation = await api.post("/api/conversations", { kind: "direct", botIds: [bot.id] });
    const { reply, metadata } = await chat(conversation.id, "Hello from the smoke test.");
    check(reply.includes(bot.name), `The reply does not come from ${bot.name}: ${brief(reply)}`);
    if (!policyDecides) check(metadata.fellBack === true, `Expected the fallback model to answer: ${brief(metadata)}`);
    check(metadata.model, `The admin's stream lost its model metadata: ${brief(metadata)}`);
    state.conversationId = conversation.id;
    return `${reply.length} chars, ${policyDecides ? "default policy's models" : "pinned routing (default policy routes no models)"}, fellBack=${metadata.fellBack}, model=${metadata.model}`;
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
    check(items[1].meta?.model && (policyDecides || items[1].meta.fellBack === true), `The stored answer lost its routing metadata: ${brief(items[1].meta)}`);
    return `${items.length} messages`;
  });

  await step("computer is running and its lease was released", async () => {
    const computer = await until("the computer to have no lease", async () => {
      const { items } = await api.get("/api/computers");
      const found = items.find((c) => c.botId === bot.id);
      return { done: Boolean(found && ["idle", "ready"].includes(found.state) && found.leases.length === 0), value: found };
    }, { timeoutMs: 20_000 });
    state.computerId = computer.id;
    state.computerProvider = computer.provider;
    return `${computer.id} ${computer.state} on ${computer.provider}, ${computer.leases.length} leases`;
  });

  await step("a command may run for at most 10 minutes", async () => {
    const res = await request("POST", `/api/computers/${state.computerId}/exec`, { command: "true", timeoutMs: 2_000_000_000 }, { expect: [400] });
    check(/10 minutes/.test(res.json?.error?.message ?? ""), `Unexpected answer: ${brief(res.json)}`);
    return "400";
  });

  if (state.computerProvider === "unkernel") {
    await step("the computer cannot reach the server, the host's network or the metadata address", async () => {
      const port = new URL(base).port || (base.startsWith("https:") ? "443" : "80");
      const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
      const targets = [`http://169.254.169.254/latest/meta-data/`, `http://10.0.2.2:${port}/api/health`, ...(lan ? [`http://${lan}:${port}/api/health`] : [])];
      for (const url of targets) {
        const result = await api.post(`/api/computers/${state.computerId}/exec`, { command: `wget -q -T 5 -O - '${url}'`, timeoutMs: 30_000 });
        check(result.exitCode !== 0 && !result.stdout.includes("version"), `The computer reached ${url}: ${brief(result)}`);
      }
      return `${targets.length} addresses refused`;
    });
  }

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
    // The same delivery id with another (validly signed) body is a conflict, not a duplicate.
    const other = JSON.stringify({ id: `evt-${run}-other`, action: "closed" });
    const conflict = await request("POST", `/hooks/${endpoint.id}`, other, {
      headers: { ...headers, "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(other).digest("hex") }, expect: [409],
    });
    check(conflict.json.error?.code === "idempotency_key_conflict" && conflict.json.deliveryId === first.json.deliveryId && !("delivery" in conflict.json),
      `The conflicting delivery answered ${brief(conflict.json)}`);
    const delivery = await until("the webhook delivery to be processed", async () => {
      const d = await api.get(`/api/webhooks/${endpoint.id}/deliveries/${first.json.deliveryId}`);
      if (d.status === "failed") fail(`The delivery failed: ${d.error}`);
      return { done: d.status === "processed", value: d };
    });
    check(delivery.request.headers["x-hub-signature-256"] === "[redacted]" && delivery.request.headers["x-github-event"] === "issues",
      `Stored headers are wrong: ${brief(delivery.request.headers)}`);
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

  if (adminEmail && adminPassword) await memberSteps(run, bot.id, conversation.id, state, state.computerId);

  await step("usage totals equal the sum of the stored model calls", usageMatchesCalls);

  // A later --expect-restore counts only restores after this point.
  state.savedAt = Date.now();
  if (stateFile) await writeFile(stateFile, JSON.stringify(state, null, 2));
  console.log(`\nSmoke test passed against ${base}${stateFile ? ` (state in ${stateFile})` : ""}.`);
}

async function persistence(file) {
  const state = JSON.parse(await readFile(file, "utf8"));
  await signInAdmin();
  if (state.memberEmail) {
    await step("member account survived and still sees no model fields", async () => {
      const member = await signIn(state.memberEmail, state.memberPassword);
      check(member.user.role === "member", `The member's role changed: ${brief(member.user)}`);
      const { items } = await api.get("/api/bots", { as: member.token });
      check(modelKeysIn(items).length === 0, "The member's bot list carries model fields after the restart.");
      await request("GET", "/api/providers", undefined, { as: member.token, expect: [403] });
      await request("GET", "/api/usage", undefined, { as: member.token, expect: [403] });
      const picture = await pictureAt("/api/auth/me/picture", member.token);
      check(picture.status === 200 && picture.bytes.equals(PICTURE), `The member's profile picture did not survive: ${picture.status}, ${picture.bytes.length} bytes.`);
      return `${state.memberEmail}, picture intact`;
    });
  }
  await step("health after restart", async () => {
    const health = await api.get("/api/health");
    check(health.ok === true, `Health is not ok: ${brief(health)}`);
    return `${health.storage.documents} + ${health.storage.objects}`;
  });
  await step("usage totals survived and still equal the stored model calls", usageMatchesCalls);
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
    const restored = events.some((e) => e.type === "restored" && (state.savedAt === undefined || e.at >= state.savedAt));
    if (expectRestore) check(restored, `The local disk was deleted, but no restore from the snapshot was recorded since the earlier run. Recent events: ${brief(events.map((e) => e.type))}`);
    return `was ${before.state}, now ${after.state}; ${restored ? "disk restored from snapshot" : "local disk reused"}; stdout "${result.stdout.trim()}"`;
  });
  console.log(`\nPersistence check passed against ${base}.`);
}

if (expectRestore && !checkFile) {
  console.error("--expect-restore goes with --check.");
  process.exit(2);
}
await (checkFile ? persistence(checkFile) : authOnly ? authSmoke() : smoke());
