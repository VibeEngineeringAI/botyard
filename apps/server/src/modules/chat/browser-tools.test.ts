import { convertToModelMessages, type UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { computerIdForBot, keys, newId, type Bot, type ComputerCoordinator, type ComputerHandle, type Conversation, type Message, type User } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { BrowserDriver } from "../coordinator/browser.ts";
import { coordinatorModule } from "../coordinator/index.ts";
import type { CdpPipe } from "../coordinator/provider.ts";
import { MockProvider } from "../coordinator/mock.ts";
import { createSettingsModule } from "../settings/index.ts";
import { promptJson } from "./attachmentCost.ts";
import {
  browserShotCacheStats,
  browserTools,
  clearBrowserShotCache,
  containsCredential,
  containsUrlCredential,
  formatUntrustedBrowserText,
  scrubBrowserTitle,
  SHOT_LRU_MAX_BYTES,
  SHOT_LRU_MAX_ENTRY_BYTES,
  TAKEOVER_TOOL,
} from "./browser-tools.ts";
import { createChatModule } from "./index.ts";
import { shortenSettledToolOutputs } from "./prompt.ts";
import { readChunks, scripted, startHarness } from "./test-helpers.ts";
import { listWaiting } from "./store.ts";
import { LeaseManager } from "./tools.ts";

function runTool(tool: { execute?: (...args: never[]) => unknown } | undefined, input: unknown, callId: string): Promise<Record<string, unknown>> {
  const exec = tool?.execute as ((input: unknown, options: { toolCallId: string; messages: unknown[] }) => unknown) | undefined;
  return Promise.resolve(exec!(input, { toolCallId: callId, messages: [] })) as Promise<Record<string, unknown>>;
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot_1",
    name: "Atlas",
    role: "Browser helper",
    instructions: "Help the user.",
    color: "#3b82f6",
    glyph: "circle",
    computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true },
    canMessage: "all",
    requireApprovalFor: [],
    createdBy: "user_owner",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("browser tools, prompt-cache safety, and attachmentCost", () => {
  it("estimates tool-result image-data and file image parts at ~1.5k tokens instead of raw base64 length", () => {
    const hugeBase64 = "A".repeat(400_000); // ~100k tokens if counted as raw text!
    const modelPrompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "browser_snapshot",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Page summary" },
                { type: "image-data", data: hugeBase64, mediaType: "image/jpeg" },
              ],
            },
          },
        ],
      },
    ];
    const estimatedChars = promptJson(modelPrompt).length;
    const approxTokens = Math.ceil(estimatedChars / 4);
    expect(approxTokens).toBeGreaterThan(1_400);
    expect(approxTokens).toBeLessThan(2_000);

    // M4: Stored browser-observation shot descriptor ALSO charges IMAGE_TOKENS before toModelOutput runs!
    const storedToolMsg = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-browser_snapshot",
            state: "output-available",
            output: {
              kind: "browser-observation",
              url: "https://example.com",
              title: "Example",
              tabs: [],
              text: "hello",
              refsEpoch: 1,
              shot: { id: "img_1", w: 1280, h: 800, mediaType: "image/jpeg" },
            },
          },
        ],
      },
    ];
    const storedTokens = Math.ceil(promptJson(storedToolMsg).length / 4);
    expect(storedTokens).toBeGreaterThan(1_400);
    expect(storedTokens).toBeLessThan(2_000);
  });

  it("is deterministic across two convertToModelMessages calls and strips settled browser shots after checkpoint", async () => {
    clearBrowserShotCache();
    const mock = new MockProvider();
    const { ctx } = await createTestApp({
      modules: [coordinatorModule(mock)],
    });
    const bot = makeBot();
    await ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
    const coordinator = ctx.services.coordinator!;
    const lease = new LeaseManager(ctx, coordinator, bot.id, "chat:conv_1", 30_000);

    try {
      const tools = browserTools({
        ctx,
        coordinator,
        lease,
        bot,
        conversationId: "conv_1",
        profile: "conversation",
        unattended: false,
        supportsVision: true,
        maxScreenshotsPerTurn: 2,
      });

      const snap1 = await runTool(tools.browser_snapshot, { screenshot: true }, "tc1");
      expect(snap1.shot).toBeDefined();
      // Verify stored output itself is compact (<2000 chars) without raw base64!
      expect(JSON.stringify(snap1).length).toBeLessThan(2000);

      const uiMessages: UIMessage[] = [
        {
          id: "msg_1",
          role: "assistant",
          parts: [
            {
              type: "tool-browser_snapshot",
              toolCallId: "tc1",
              state: "output-available",
              input: { screenshot: true },
              output: snap1,
            } as unknown as UIMessage["parts"][number],
          ],
        },
      ];

      // Two consecutive conversions must produce byte-identical model messages (prompt cache safe).
      const first = await convertToModelMessages(uiMessages, { tools });
      clearBrowserShotCache(); // Force reload from object store to prove determinism from stored bytes.
      const second = await convertToModelMessages(uiMessages, { tools });
      expect(JSON.stringify(first)).toBe(JSON.stringify(second));
      expect(JSON.stringify(first)).toContain("untrusted_browser_page");
      expect(JSON.stringify(first)).toContain("image/jpeg");

      // After a checkpoint settles msg_1, shortenSettledToolOutputs MUST strip the shot even though JSON < 2000 chars!
      // M5: Checkpoint-pruned text MUST retain its untrusted_browser_page boundary!
      const shortened = shortenSettledToolOutputs(uiMessages, new Set(["msg_1"]), 2000);
      const afterCheckpoint = await convertToModelMessages(shortened, { tools });
      const serialized = JSON.stringify(afterCheckpoint);
      expect(serialized).toContain("[screenshot omitted]");
      expect(serialized).toContain("untrusted_browser_page_");
      expect(serialized).not.toContain("image/jpeg");

      // Per-turn screenshot budget (max 2): 2nd succeeds, 3rd returns text-only with explanation.
      const snap2 = await runTool(tools.browser_snapshot, { screenshot: true }, "tc2");
      expect(snap2.shot).toBeDefined();
      const snap3 = await runTool(tools.browser_snapshot, { screenshot: true }, "tc3");
      expect(snap3.shot).toBeUndefined();
      expect(String(snap3.note)).toContain("Screenshot limit reached");
    } finally {
      await lease.release();
    }
  });

  it("omits images for non-vision models, blocks credentials in browser_type, and handles unattended takeover", async () => {
    const mock = new MockProvider();
    const { ctx } = await createTestApp({ modules: [coordinatorModule(mock)] });
    const bot = makeBot();
    await ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
    const coordinator = ctx.services.coordinator!;
    const lease = new LeaseManager(ctx, coordinator, bot.id, "chat:conv_2", 30_000);
    let unattendedHookCalled = false;

    try {
      const tools = browserTools({
        ctx,
        coordinator,
        lease,
        bot,
        conversationId: "conv_2",
        profile: "conversation",
        unattended: true,
        supportsVision: false,
        onUnattendedTakeover: () => { unattendedHookCalled = true; },
      });

      // Tool descriptions stay static across vision/non-vision tiers for prompt-cache stability;
      // non-vision models simply omit screenshot bytes and note it in the tool output.
      const snap = await runTool(tools.browser_snapshot, { screenshot: true }, "tc1");
      expect(snap.shot).toBeUndefined();
      expect(String(snap.note)).toContain("does not accept images");

      // Credential checks block passwords, tokens, private keys, and Luhn-valid card numbers.
      expect(containsCredential("sk-1234567890abcdef1234")).not.toBeNull();
      expect(containsCredential("password=mysecret")).not.toBeNull();
      expect(containsCredential("4532 0151 1283 0366")).not.toBeNull();
      expect(containsCredential("Hello world")).toBeNull();

      await expect(runTool(tools.browser_type, { text: "password=supersecret" }, "tc2"))
        .rejects.toThrow(/request_human_takeover/i);

      // Unattended request_human_takeover returns no_one_present and fires unified pause hook.
      const res = await runTool(
        tools[TAKEOVER_TOOL],
        { reason: "login", message: "Sign in to portal" },
        "tc3",
      );
      expect(res.status).toBe("no_one_present");
      expect(unattendedHookCalled).toBe(true);
    } finally {
      await lease.release();
    }
  });
});

describe("browser HTTP route authorization matrix and logging hygiene", () => {
  it("enforces reader/participant/bot-profile permissions, CSRF origin, epoch 409, JPEG images, and no input logging", async () => {
    const logs: Array<{ scope: string; message: string; extra?: Record<string, unknown> }> = [];
    const mock = new MockProvider();
    const { app, ctx } = await createTestApp({
      modules: [coordinatorModule(mock), createChatModule(), createSettingsModule()],
    });
    const origLog = ctx.log;
    ctx.log = (scope, message, extra) => {
      logs.push({ scope, message, extra });
      origLog(scope, message, extra);
    };

    const owner = { userId: "user_owner", role: "member", name: "Alice", email: "alice@example.com", via: "session" };
    const member = { userId: "user_member", role: "member", name: "Bob", email: "bob@example.com", via: "session" };
    const outsider = { userId: "user_out", role: "member", name: "Eve", email: "eve@example.com", via: "session" };
    const viewerHeader = (v: typeof owner) => ({ [TEST_VIEWER_HEADER]: JSON.stringify(v) });

    const bot = makeBot({ id: "bot_shared", createdBy: "user_owner" });
    const botPersistent = makeBot({
      id: "bot_persist",
      createdBy: "user_owner",
      computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true, browser: { profile: "bot" } },
    });
    await ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
    await ctx.docs.put(keys.workspace, keys.bot(botPersistent.id), botPersistent);

    const now = ctx.now();
    const directConv: Conversation = {
      id: "conv_direct",
      kind: "direct",
      title: "Direct",
      botIds: [bot.id],
      maxBotTurns: 3,
      ownerId: owner.userId,
      memberIds: [],
      createdAt: now,
      updatedAt: now,
    };
    const runConv: Conversation = {
      id: "conv_run",
      kind: "run",
      title: "Routine run",
      botIds: [bot.id],
      maxBotTurns: 3,
      ownerId: owner.userId,
      memberIds: [],
      createdAt: now,
      updatedAt: now,
    };
    const persistGroup: Conversation = {
      id: "conv_persist",
      kind: "group",
      title: "Shared profile group",
      botIds: [botPersistent.id, bot.id],
      maxBotTurns: 3,
      ownerId: owner.userId,
      memberIds: [member.userId],
      createdAt: now,
      updatedAt: now,
    };
    await ctx.docs.put(keys.workspace, keys.conversation(directConv.id), directConv);
    await ctx.docs.put(keys.workspace, keys.conversation(runConv.id), runConv);
    await ctx.docs.put(keys.workspace, keys.conversation(persistGroup.id), persistGroup);

    // 1. Non-reader gets 404 on browser session, stream, control, and input.
    expect((await app.request(`/api/conversations/${directConv.id}/browser`, { headers: viewerHeader(outsider) })).status).toBe(404);
    expect((await app.request(`/api/conversations/${directConv.id}/browser/stream`, { headers: viewerHeader(outsider) })).status).toBe(404);
    expect((await app.request(`/api/conversations/${directConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(outsider), "content-type": "application/json" },
      body: JSON.stringify({ action: "take" }),
    })).status).toBe(404);

    // 2. Reader of read-only run conversation gets 403 on control take.
    expect((await app.request(`/api/conversations/${runConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "take" }),
    })).status).toBe(403);

    // 3. Persistent `bot` profile requires mayManage on GET /browser, GET /browser/stream, AND POST /control (H3).
    const persistGetDeny = await app.request(`/api/conversations/${persistGroup.id}/browser?botId=${botPersistent.id}`, {
      headers: viewerHeader(member),
    });
    expect(persistGetDeny.status).toBe(403);
    const persistStreamDeny = await app.request(`/api/conversations/${persistGroup.id}/browser/stream?botId=${botPersistent.id}`, {
      headers: viewerHeader(member),
    });
    expect(persistStreamDeny.status).toBe(403);
    const persistDeny = await app.request(`/api/conversations/${persistGroup.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(member), "content-type": "application/json" },
      body: JSON.stringify({ action: "take", botId: botPersistent.id }),
    });
    expect(persistDeny.status).toBe(403);

    // 4. Participant Alice takes control of direct conversation's browser.
    const takeRes = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "take" }),
    });
    expect(takeRes.status).toBe(200);
    const taken = (await takeRes.json()) as { mode: string; epoch: number };
    expect(taken.mode).toBe("human-control");

    // 5. Wrong epoch on /input -> 409.
    const staleInput = await app.request(`/api/conversations/${directConv.id}/browser/input`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ epoch: taken.epoch + 99, events: [{ t: "text", s: "secret-password-do-not-log" }] }),
    });
    expect(staleInput.status).toBe(409);

    // 6. Correct epoch on /input -> 200, and input body MUST NOT appear in server logs!
    const okInput = await app.request(`/api/conversations/${directConv.id}/browser/input`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ epoch: taken.epoch, events: [{ t: "text", s: "TOP_SECRET_TAKEOVER_PASSWORD_999" }] }),
    });
    expect(okInput.status).toBe(200);
    expect(JSON.stringify(logs)).not.toContain("TOP_SECRET_TAKEOVER_PASSWORD_999");

    // 7. Handback returns explicit disclosure and stores redacted handback message.
    const returnRes = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "return", note: "Signed in", continue: false }),
    });
    expect(returnRes.status).toBe(200);
    const returned = (await returnRes.json()) as { mode: string; disclosure: { redacted: boolean; imageId?: string } };
    expect(returned.mode).toBe("idle");
    expect(returned.disclosure.redacted).toBe(true);

    // 8. Stored JPEG screenshot is served with Content-Type: image/jpeg.
    const imgId = returned.disclosure.imageId ?? newId("img", ctx.now());
    const imgRes = await app.request(`/api/conversations/${directConv.id}/images/${imgId}`, {
      headers: viewerHeader(owner),
    });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/jpeg");
  });

  it("omits AX tree & screenshot on group-chat handback, queues handback without 409 when busy, and enforces requireOpenGroup on /browser/input", async () => {
    const mock = new MockProvider();
    const chat = createChatModule({ busyWaitMs: 50, busyGraceMs: 20 });
    const { app, ctx } = await createTestApp({
      modules: [coordinatorModule(mock), chat, createSettingsModule()],
    });

    const owner = { userId: "user_owner", role: "member", name: "Alice", email: "alice@example.com", via: "session" };
    const member = { userId: "user_member", role: "member", name: "Bob", email: "bob@example.com", via: "session" };
    const viewerHeader = (v: typeof owner) => ({ [TEST_VIEWER_HEADER]: JSON.stringify(v) });

    const botA = makeBot({ id: "bot_a", createdBy: owner.userId });
    const botB = makeBot({ id: "bot_b", createdBy: owner.userId });
    await ctx.docs.put(keys.workspace, keys.bot(botA.id), botA);
    await ctx.docs.put(keys.workspace, keys.bot(botB.id), botB);

    const now = ctx.now();
    const groupConv: Conversation = {
      id: "conv_grp",
      kind: "group",
      title: "Team Chat",
      botIds: [botA.id, botB.id],
      maxBotTurns: 3,
      ownerId: owner.userId,
      memberIds: [member.userId],
      createdAt: now,
      updatedAt: now,
    };
    const directConv: Conversation = {
      id: "conv_lock",
      kind: "direct",
      title: "Lock test",
      botIds: [botA.id],
      maxBotTurns: 3,
      ownerId: owner.userId,
      memberIds: [],
      createdAt: now,
      updatedAt: now,
    };
    await ctx.docs.put(keys.workspace, keys.conversation(groupConv.id), groupConv);
    await ctx.docs.put(keys.workspace, keys.conversation(directConv.id), directConv);

    // 1. Group-chat handback omits AX tree and JPEG screenshot so other members never see private takeover content.
    const grpTake = await app.request(`/api/conversations/${groupConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "take", botId: botA.id }),
    });
    expect(grpTake.status).toBe(200);
    const grpTaken = (await grpTake.json()) as { epoch: number };

    const grpReturn = await app.request(`/api/conversations/${groupConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "return", botId: botA.id, note: "Finished login", continue: false }),
    });
    expect(grpReturn.status).toBe(200);
    const grpReturned = (await grpReturn.json()) as { disclosure: { screenshotIncluded: boolean; imageId?: string } };
    expect(grpReturned.disclosure.screenshotIncluded).toBe(false);
    expect(grpReturned.disclosure.imageId).toBeUndefined();

    const grpMessages = (await ctx.docs.query<Message>(keys.messages(groupConv.id), { prefix: "msg#" })).items.map((d) => d.data);
    expect(grpMessages).toHaveLength(1);
    const textPart = grpMessages[0]!.parts.find((p) => p.type === "text") as { text: string };
    expect(textPart.text).toContain("Finished login");
    expect(textPart.text).toContain("Page snapshot omitted in shared group chat.");
    expect(grpMessages[0]!.parts.some((p) => p.type === "file")).toBe(false);

    // 2. Deleted bot closes the group -> /browser/input returns 409 read_only.
    await ctx.docs.delete(keys.workspace, keys.bot(botB.id));
    const closedInput = await app.request(`/api/conversations/${groupConv.id}/browser/input`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ botId: botA.id, epoch: grpTaken.epoch, events: [{ t: "text", s: "hi" }] }),
    });
    expect(closedInput.status).toBe(409);

    // 3. Handback while a turn holds the conversation lock releases control immediately (200) and
    // enqueues the handback message in the waiting list so the user is never trapped in human-control
    // and no handback observation/note is ever dropped.
    const lockTake = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
      method: "POST",
      headers: { ...viewerHeader(owner), "content-type": "application/json" },
      body: JSON.stringify({ action: "take" }),
    });
    expect(lockTake.status).toBe(200);
    const held = await chat.engine!.lock(directConv.id, "other-turn");
    expect(held).not.toBeNull();
    try {
      const busyReturn = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
        method: "POST",
        headers: { ...viewerHeader(owner), "content-type": "application/json" },
        body: JSON.stringify({ action: "return", note: "Must not drop", continue: false }),
      });
      expect(busyReturn.status).toBe(200);
      expect(ctx.services.coordinator!.screens!.isHumanControlled(computerIdForBot(botA.id), directConv.id)).toBe(false);
      const queued = await listWaiting(ctx, directConv.id);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.noReply).toBe(true);
      expect(queued[0]!.mode).toBe("queue");
      const queuedText = queued[0]!.parts.find((p) => p.type === "text") as { text: string };
      expect(queuedText.text).toContain("Must not drop");

      // With continue: true while busy, it queues as a steerable handback (noReply omitted).
      const lockTake2 = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
        method: "POST",
        headers: { ...viewerHeader(owner), "content-type": "application/json" },
        body: JSON.stringify({ action: "take" }),
      });
      expect(lockTake2.status).toBe(200);
      const busyContinue = await app.request(`/api/conversations/${directConv.id}/browser/control`, {
        method: "POST",
        headers: { ...viewerHeader(owner), "content-type": "application/json" },
        body: JSON.stringify({ action: "return", note: "Resume now", continue: true }),
      });
      expect(busyContinue.status).toBe(200);
      expect(ctx.services.coordinator!.screens!.isHumanControlled(computerIdForBot(botA.id), directConv.id)).toBe(false);
      const queuedAfter = await listWaiting(ctx, directConv.id);
      expect(queuedAfter).toHaveLength(2);
      expect(queuedAfter[1]!.noReply).toBeUndefined();
      expect(queuedAfter[1]!.mode).toBe("steer");
    } finally {
      await held!.release();
    }
  });
});

describe("browser security hardening (URL/title scrubbing, credential guard, LRU byte cap, unattended auth & pause)", () => {
  it("strips OAuth query/fragment URLs and scrubs card/OTP/recovery titles in persistObservation and formatUntrustedBrowserText", async () => {
    const formatted = formatUntrustedBrowserText({
      url: "https://app.example.com/callback?code=oauth_secret_123&state=xyz#access_token=tok_secret_999",
      origin: "https://app.example.com",
      title: "Code 849201 | Card 4532-0151-1283-0366 | Recovery A1B2-C3D4-E5F6",
      tabs: [
        { index: 0, active: true, title: "OTP 551234", url: "https://app.example.com/auth?token=abc#id_token=def" },
        { index: 1, active: false, title: "Backup 9F4A-2B1C", url: "https://mail.example.com/inbox?key=secret" },
      ],
      text: "Hello",
      refsEpoch: 1,
    });
    expect(formatted).toContain("URL: https://app.example.com/callback");
    expect(formatted).not.toContain("oauth_secret_123");
    expect(formatted).not.toContain("tok_secret_999");
    expect(formatted).not.toContain("849201");
    expect(formatted).not.toContain("4532-0151-1283-0366");
    expect(formatted).not.toContain("A1B2-C3D4-E5F6");
    expect(formatted).not.toContain("551234");
    expect(formatted).not.toContain("9F4A-2B1C");
    expect(formatted).not.toContain("id_token");
    expect(formatted).not.toContain("?key=secret");
    expect(scrubBrowserTitle("Sign in — self-hosted-workspace")).toBe("Sign in — self-hosted-workspace");
  });

  it("blocks multi-call 1-char-at-a-time credential typing in browser_type and credential URLs in browser_open", async () => {
    const mock = new MockProvider();
    const { ctx } = await createTestApp({ modules: [coordinatorModule(mock)] });
    const bot = makeBot();
    await ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
    const coordinator = ctx.services.coordinator!;
    const lease = new LeaseManager(ctx, coordinator, bot.id, "chat:conv_cred", 30_000);

    try {
      const tools = browserTools({
        ctx,
        coordinator,
        lease,
        bot,
        conversationId: "conv_cred",
        profile: "conversation",
        unattended: false,
        supportsVision: false,
      });

      // Multi-call chunked API token typing on the same ref must be caught.
      await runTool(tools.browser_type, { ref: "e1", text: "sk-123456" }, "t1");
      await expect(runTool(tools.browser_type, { ref: "e1", text: "7890abcdef1234" }, "t2"))
        .rejects.toThrow(/request_human_takeover/i);

      // 1-char-at-a-time card number typing must be caught once enough digits pass Luhn.
      const card = "4532015112830366";
      let blockedMessage: string | undefined;
      for (let i = 0; i < card.length; i++) {
        try {
          await runTool(tools.browser_type, { ref: "e2", text: card[i]! }, `c${i}`);
        } catch (err) {
          blockedMessage = err instanceof Error ? err.message : String(err);
          break;
        }
      }
      expect(blockedMessage).toMatch(/payment card/i);

      // browser_open refuses URLs carrying credentials/tokens/cards in query, fragment, or userinfo.
      expect(containsUrlCredential("https://example.com/docs?page=2")).toBeNull();
      await expect(runTool(tools.browser_open, { url: "https://example.com/cb#access_token=eyJhbGciOi" }, "o1"))
        .rejects.toThrow(/request_human_takeover/i);
      await expect(runTool(tools.browser_open, { url: "https://user:superpass@example.com/login" }, "o2"))
        .rejects.toThrow(/request_human_takeover/i);
      await expect(runTool(tools.browser_open, { url: "https://example.com/pay?card=4532-0151-1283-0366" }, "o3"))
        .rejects.toThrow(/payment card/i);
    } finally {
      await lease.release();
    }
  });

  it("enforces byte cap and max per-entry size on the screenshot LRU cache", async () => {
    clearBrowserShotCache();
    const mock = new MockProvider();
    const { ctx } = await createTestApp({ modules: [coordinatorModule(mock)] });
    const bot = makeBot();
    await ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
    const coordinator = ctx.services.coordinator!;
    const lease = new LeaseManager(ctx, coordinator, bot.id, "chat:conv_lru", 30_000);

    try {
      const oversizeBytes = new Uint8Array(Math.ceil((SHOT_LRU_MAX_ENTRY_BYTES * 3) / 4) + 1024);
      const mediumBytes = new Uint8Array(1_200_000); // ~1.6 MB base64, under 2 MiB entry limit
      let call = 0;
      vi.spyOn(coordinator.screens!, "runBotAction").mockImplementation(async () => ({
        paused: false as const,
        epoch: 1,
        observation: {
          url: "https://example.com/page?code=strip_me",
          origin: "https://example.com",
          title: "Code 123456",
          tabs: [{ index: 0, active: true, title: "Tab 654321", url: "https://example.com/t?token=abc" }],
          text: "body",
          refsEpoch: 1,
          width: 1280,
          height: 800,
          screenshot: call++ === 0 ? oversizeBytes : mediumBytes,
        },
      }));

      const tools = browserTools({
        ctx,
        coordinator,
        lease,
        bot,
        conversationId: "conv_lru",
        profile: "conversation",
        unattended: false,
        supportsVision: true,
        maxScreenshotsPerTurn: 20,
      });

      // Entry exceeding SHOT_LRU_MAX_ENTRY_BYTES is stored in object store but NOT cached in LRU.
      const first = await runTool(tools.browser_snapshot, { screenshot: true }, "s0");
      expect(first.shot).toBeDefined();
      expect(first.url).toBe("https://example.com/page");
      expect(first.title).not.toContain("123456");
      expect(browserShotCacheStats().count).toBe(0);

      // Adding 15 x ~1.6 MB base64 entries (~24 MB total) must stay strictly <= SHOT_LRU_MAX_BYTES (16 MiB).
      for (let i = 1; i <= 15; i++) {
        await runTool(tools.browser_snapshot, { screenshot: true }, `s${i}`);
      }
      const stats = browserShotCacheStats();
      expect(stats.bytes).toBeLessThanOrEqual(SHOT_LRU_MAX_BYTES);
      expect(stats.count).toBeGreaterThan(0);
      expect(stats.count).toBeLessThan(15);
    } finally {
      clearBrowserShotCache();
      await lease.release();
    }
  });

  it("enforces manager authorization for unattended profile:'bot' and wires unattended takeover to pauseForHumanTakeover without deadlock", async () => {
    const h = await startHarness(
      { resolveModel: () => scripted([{ tool: "browser_snapshot", input: {} }, { text: "Done." }]) },
      {},
      undefined,
      [coordinatorModule(new MockProvider()), createSettingsModule()],
    );
    try {
      const ownerViewer = await h.addUser("user_owner", "member");
      const memberViewer = await h.addUser("user_member", "member");
      const adminViewer = await h.addUser("user_admin", "admin");
      const disabledOwner: User = { id: "user_disabled", email: "dis@example.com", name: "Disabled", role: "member", disabled: true, createdAt: h.ctx.now(), updatedAt: h.ctx.now() };
      await h.ctx.docs.put(keys.workspace, keys.user(disabledOwner.id), disabledOwner);

      const bot = await h.addBot("PersistRun", {
        id: "bot_persist_run",
        createdBy: ownerViewer.userId,
        computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true, browser: { profile: "bot" } },
      });
      const disabledBot = await h.addBot("DisabledOwner", {
        id: "bot_disabled_owner",
        createdBy: disabledOwner.id,
        computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true, browser: { profile: "bot" } },
      });

      const seenProfiles: string[] = [];
      const origRunBotAction = h.ctx.services.coordinator!.screens!.runBotAction.bind(h.ctx.services.coordinator!.screens!);
      vi.spyOn(h.ctx.services.coordinator!.screens!, "runBotAction").mockImplementation(async (compId, convId, opts) => {
        seenProfiles.push(opts.profile);
        return origRunBotAction(compId, convId, opts);
      });

      // Non-manager member running unattended on owner's bot MUST get "conversation", NOT "bot"!
      await h.chat.engine!.run({ botId: bot.id, prompt: "Check", trigger: { type: "routine" }, ownerId: memberViewer.userId });
      expect(seenProfiles.at(-1)).toBe("conversation");

      // Ownerless unattended run MUST get "conversation"!
      await h.chat.engine!.run({ botId: bot.id, prompt: "Check", trigger: { type: "routine" } });
      expect(seenProfiles.at(-1)).toBe("conversation");

      // Disabled bot creator MUST get "conversation"!
      await h.chat.engine!.run({ botId: disabledBot.id, prompt: "Check", trigger: { type: "routine" }, ownerId: disabledOwner.id });
      expect(seenProfiles.at(-1)).toBe("conversation");

      // Enabled creator gets "bot".
      await h.chat.engine!.run({ botId: bot.id, prompt: "Check", trigger: { type: "routine" }, ownerId: ownerViewer.userId });
      expect(seenProfiles.at(-1)).toBe("bot");

      // Enabled admin gets "bot".
      await h.chat.engine!.run({ botId: bot.id, prompt: "Check", trigger: { type: "routine" }, ownerId: adminViewer.userId });
      expect(seenProfiles.at(-1)).toBe("bot");
    } finally {
      await h.close();
    }

    // Unattended run with approvalMode:"pause" calling request_human_takeover pauses via approvals service AFTER lock release.
    const h2 = await startHarness(
      { resolveModel: () => scripted([{ tool: TAKEOVER_TOOL, input: { reason: "login", message: "Please sign in to portal" } }, { text: "Waiting for sign-in." }]) },
      {},
      undefined,
      [coordinatorModule(new MockProvider()), createSettingsModule()],
    );
    try {
      const ownerViewer = await h2.addUser("user_owner", "member");
      const bot = await h2.addBot("TakeoverBot", {
        id: "bot_takeover_run",
        createdBy: ownerViewer.userId,
        computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true, browser: { profile: "conversation" } },
      });

      const runRes = await h2.chat.engine!.run({
        botId: bot.id,
        prompt: "Log in",
        trigger: { type: "routine" },
        ownerId: ownerViewer.userId,
        approvalMode: "pause",
        approvalTtlMs: 60_000,
      });
      expect(runRes.pendingApproval).toBeDefined();
      expect(runRes.pendingApproval?.generation).toBe(1);

      const inbox = (await h2.call("GET", "approvals", undefined, 200, ownerViewer)).items as Array<{
        kind: string;
        conversationId: string;
        takeover?: { reason: string };
      }>;
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.kind).toBe("human_takeover");
      expect(inbox[0]!.conversationId).toBe(runRes.conversationId);
      expect(inbox[0]!.takeover?.reason).toBe("login");
    } finally {
      await h2.close();
    }
  });
});

/** A minimal Chromium over the CDP pipe protocol: one page whose AX tree never changes. Counts each method. */
function staticPageCdp(): { pipe: CdpPipe; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const listeners = new Set<(chunk: Uint8Array) => void>();
  const answer = (method: string, params: Record<string, unknown> | undefined): Record<string, unknown> => {
    switch (method) {
      case "Target.createBrowserContext": return { browserContextId: "ctx-1" };
      case "Target.createTarget": return { targetId: "tgt-1" };
      case "Target.attachToTarget": return { sessionId: "sess-1" };
      case "Target.getTargetInfo": return { targetInfo: { targetId: params?.targetId, title: "Docs" } };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "main", url: "https://docs.example/start" } } };
      case "Accessibility.getFullAXTree":
        return { nodes: [{ role: { value: "button" }, name: { value: "A button with a label long enough to skip the empty-page shot" }, backendDOMNodeId: 1 }] };
      case "Page.captureScreenshot": return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64") };
      default: return {};
    }
  };
  const pipe: CdpPipe = {
    closed: false,
    async write(chunk) {
      const cmd = JSON.parse(Buffer.from(chunk).subarray(0, -1).toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
      calls.set(cmd.method, (calls.get(cmd.method) ?? 0) + 1);
      const reply = Buffer.from(`${JSON.stringify({ id: cmd.id, result: answer(cmd.method, cmd.params) })}\0`, "utf8");
      queueMicrotask(() => { for (const l of listeners) l(reply); });
    },
    async close() {},
    onData(l) { listeners.add(l); return () => listeners.delete(l); },
    onClose() { return () => {}; },
  };
  return { pipe, calls };
}

describe("browser tools fallback screenshot", () => {
  it("attaches a screenshot to an action that changed no page text without reading the AX tree a second time", async () => {
    clearBrowserShotCache();
    const { ctx } = await createTestApp({ modules: [] });
    const { pipe, calls } = staticPageCdp();
    const driver = new BrowserDriver({ openPipe: async () => pipe, memoryMiB: 1024 });
    const lease = {
      withComputer: <T>(fn: (computer: ComputerHandle) => Promise<T>) => fn({ browser: driver } as unknown as ComputerHandle),
    } as unknown as LeaseManager;
    const tools = browserTools({
      ctx,
      coordinator: {} as ComputerCoordinator,
      lease,
      bot: makeBot(),
      conversationId: "conv_fb",
      profile: "conversation",
      unattended: false,
      supportsVision: true,
    });
    const first = await runTool(tools.browser_click, { x: 10, y: 10 }, "c1");
    expect(first.shot).toBeUndefined();
    const axBefore = calls.get("Accessibility.getFullAXTree") ?? 0;
    const shotsBefore = calls.get("Page.captureScreenshot") ?? 0;
    const second = await runTool(tools.browser_click, { x: 10, y: 10 }, "c2");
    expect(second.shot).toBeDefined();
    expect(second.text).toBe(first.text);
    expect((calls.get("Accessibility.getFullAXTree") ?? 0) - axBefore).toBe(1);
    expect((calls.get("Page.captureScreenshot") ?? 0) - shotsBefore).toBe(1);
    await driver.close();
  });
});

describe("human browser control vs turn stop condition", () => {
  it("does not abort a multi-step turn when the user already held browser control before the turn started", async () => {
    const mock = new MockProvider();
    let model = scripted([
      { tool: "computer_exec", input: { command: "echo ok" } },
      { text: "Ran the shell command and here is why." },
    ]);
    const h = await startHarness(
      { resolveModel: () => model, busyGraceMs: 0 },
      {},
      undefined,
      [coordinatorModule(mock), createSettingsModule()],
    );
    await h.addProvider({ id: "p1", kind: "openai", name: "Test" }, "key");
    const owner = await h.addUser("u_ctrl", "admin");
    const bot = await h.addBot("HNBot", {
      createdBy: owner.userId,
      computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true },
      routing: { primary: { provider: "p1", model: "m1" }, fallbacks: [] },
    });
    const conv = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, owner);

    // Human takes control of the browser BEFORE sending a chat message.
    await h.call("POST", `conversations/${conv.id}/browser/control`, { action: "take" }, 200, owner);
    expect(h.ctx.services.coordinator!.screens!.isHumanControlled(computerIdForBot(bot.id), conv.id)).toBe(true);

    // 1. A turn using computer_exec must finish step 2 and write its text reply (no data-takeover).
    const res1 = await h.send(conv.id, "Why did we open that page?", {}, owner);
    expect(res1.status).toBe(200);
    await res1.text();
    const msgs1 = await h.messages(conv.id, owner);
    const reply1 = msgs1.at(-1)!;
    expect(reply1.role).toBe("assistant");
    expect(reply1.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.includes("Ran the shell command"))).toBe(true);
    expect(reply1.parts.some((p) => p.type === "data-takeover")).toBe(false);

    // 2. Even if the bot calls a browser tool while pre-existing control is held, it gets paused_for_human
    // and can still write a text reply rather than silently terminating.
    model = scripted([
      { tool: "browser_snapshot", input: { screenshot: false } },
      { text: "You still have control of the browser; hand it back whenever you are ready." },
    ]);
    const res2 = await h.send(conv.id, "Check the browser", {}, owner);
    expect(res2.status).toBe(200);
    await res2.text();
    const msgs2 = await h.messages(conv.id, owner);
    const reply2 = msgs2.at(-1)!;
    expect(reply2.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.includes("hand it back"))).toBe(true);
    expect(reply2.parts.some((p) => p.type === "data-takeover")).toBe(false);

    // 3. After handing control back, a NEW takeover mid-turn DOES stop the turn after step 1 and streams+stores data-takeover.
    await h.call("POST", `conversations/${conv.id}/browser/control`, { action: "return", continue: false }, 200, owner);
    expect(h.ctx.services.coordinator!.screens!.isHumanControlled(computerIdForBot(bot.id), conv.id)).toBe(false);

    let tookMidTurn = false;
    model = scripted(
      [
        { tool: "computer_exec", input: { command: "echo step1" } },
        { text: "Should not run after mid-turn takeover" },
      ],
      {
        before: async (callIndex) => {
          if (callIndex === 0 && !tookMidTurn) {
            tookMidTurn = true;
            await h.call("POST", `conversations/${conv.id}/browser/control`, { action: "take" }, 200, owner);
          }
        },
      },
    );
    const res3 = await h.send(conv.id, "Do work while I take over", {}, owner);
    const chunks = await readChunks(res3);
    const types = chunks.map((c) => c.type);
    expect(types.filter((type) => type === "data-takeover")).toHaveLength(1);
    expect(types.indexOf("data-takeover")).toBeLessThan(types.indexOf("finish"));
    const msgs3 = await h.messages(conv.id, owner);
    const reply3 = msgs3.at(-1)!;
    expect(reply3.parts.some((p) => p.type === "data-takeover")).toBe(true);
    expect(reply3.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.includes("Should not run"))).toBe(false);
  });

  it.each([false, true])("releases control during an active command and preserves a large handback with continue=%s", async (resume) => {
    const mock = new MockProvider();
    let releaseExec!: () => void;
    let execStarted!: () => void;
    const execReady = new Promise<void>((r) => { execStarted = r; });
    const execGate = new Promise<void>((r) => { releaseExec = r; });
    const model = scripted([
      { tool: "computer_exec", input: { command: "sleep" } },
      { text: "Finished the original turn." },
    ]);
    const h = await startHarness(
      { resolveModel: () => model, busyGraceMs: 0, busyWaitMs: 25 },
      {},
      undefined,
      [coordinatorModule(mock), createSettingsModule()],
    );
    // Gate exec on the mock computer so the turn stays in flight while the user releases control.
    const origAcquire = h.ctx.services.coordinator!.acquire.bind(h.ctx.services.coordinator!);
    h.ctx.services.coordinator!.acquire = async (botId, opts) => {
      const handle = await origAcquire(botId, opts);
      const origExec = handle.exec.bind(handle);
      handle.exec = async (cmd, execOpts) => {
        execStarted();
        await execGate;
        return origExec(cmd, execOpts);
      };
      return handle;
    };

    await h.addProvider({ id: "p1", kind: "openai", name: "Test" }, "key");
    const owner = await h.addUser("u_busy_rel", "admin");
    const bot = await h.addBot("BusyBot", {
      createdBy: owner.userId,
      computer: { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 2048, distro: "alpine", network: true },
      routing: { primary: { provider: "p1", model: "m1" }, fallbacks: [] },
    });
    const conv = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, owner);

    // User already holds browser control before sending a message.
    await h.call("POST", `conversations/${conv.id}/browser/control`, { action: "take" }, 200, owner);
    const turnPromise = h.send(conv.id, "Run something", {}, owner);
    await execReady;

    // A 220 KiB JPEG exceeds the document limit once encoded for an image-capable model.
    const screens = h.ctx.services.coordinator!.screens!;
    const returnControl = screens.returnControl.bind(screens);
    const jpeg = Buffer.alloc(220 * 1024, 1);
    vi.spyOn(screens, "returnControl").mockImplementationOnce(async (...args) => {
      const result = await returnControl(...args);
      result.disclosure.observation!.screenshot = jpeg;
      return result;
    });
    try {
      const released = await h.call("POST", `conversations/${conv.id}/browser/control`, { action: "return", note: "Done looking", continue: resume }, 200, owner);
      expect(released.mode).toBe("idle");
      expect(screens.isHumanControlled(computerIdForBot(bot.id), conv.id)).toBe(false);
    } finally {
      releaseExec();
    }
    const chunks = await readChunks(await turnPromise);
    await h.idle();

    expect(model.doStreamCalls).toHaveLength(2);
    expect(chunks.some((c) => c.type === "steering-message")).toBe(resume);
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt).includes("Done looking")).toBe(resume);
    const allMsgs = await h.messages(conv.id, owner);
    expect(allMsgs.some((m) => m.role === "assistant" && m.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.includes("Finished the original turn.")))).toBe(true);
    const handbacks = allMsgs.filter((m) => m.role === "user" && m.parts.some((p) => p.type === "data-handback"));
    expect(handbacks).toHaveLength(1);
    expect(handbacks[0]!.parts.find((p) => p.type === "text")?.text).toContain("Done looking");
    expect(handbacks[0]!.parts.find((p) => p.type === "file")?.url).toBe(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
    expect(await listWaiting(h.ctx, conv.id)).toHaveLength(0);
  });
});
