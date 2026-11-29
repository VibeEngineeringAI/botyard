import { convertToModelMessages, type UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { keys, newId, type Bot, type Conversation } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { coordinatorModule } from "../coordinator/index.ts";
import { MockProvider } from "../coordinator/mock.ts";
import { createSettingsModule } from "../settings/index.ts";
import { promptJson } from "./attachmentCost.ts";
import { browserTools, clearBrowserShotCache, containsCredential, TAKEOVER_TOOL } from "./browser-tools.ts";
import { createChatModule } from "./index.ts";
import { shortenSettledToolOutputs } from "./prompt.ts";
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
});
