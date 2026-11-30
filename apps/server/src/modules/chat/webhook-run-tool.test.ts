import { afterEach, expect, it } from "vitest";
import { Bot, type Message } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { timeStamp, transcriptFor } from "./prompt.ts";
import { createConversation, putMessage } from "./store.ts";
import { ToolError, withPlainErrors } from "./tools.ts";
import { webhookRunTool } from "./webhook-run-tool.ts";

const at = Date.UTC(2026, 10, 30, 9, 15);
const bot = Bot.parse({ id: "bot_a", name: "Atlas", color: "#3867C8", glyph: "circle", createdAt: 1, updatedAt: 1, computer: {} });
let app: BotyardApp | undefined;
afterEach(async () => { await app?.shutdown(); app = undefined; });

function report(runId: string, messageId: string): Message {
  return {
    id: "msg_report", conversationId: "direct", role: "assistant", author: { type: "bot", botId: bot.id }, createdAt: at,
    meta: { trigger: "webhook-result:dlv_1" },
    parts: [{ type: "text", text: "Deploy\n\nDone" }, { type: "data-webhook-run", data: { conversationId: runId, messageId } }],
  };
}

it("shows the model a webhook report's run ID and time", () => {
  const [turn] = transcriptFor(bot, [report("run_1", "msg_1")], new Map([[bot.id, "Atlas"]]));
  expect(turn).toMatchObject({ role: "user", parts: [{ type: "text", text: `[${timeStamp(at)}] [Automated webhook report from Atlas, run ID run_1]\nDeploy\n\nDone` }] });
});

it("reads a run's denied calls with their reason and reports failures as plain sentences", async () => {
  app = await createTestApp({ modules: [] });
  const { ctx } = app;
  const direct = await createConversation(ctx, { kind: "direct", botIds: [bot.id], ownerId: SERVICE_VIEWER.userId });
  const run = await createConversation(ctx, { kind: "run", botIds: [bot.id], ownerId: SERVICE_VIEWER.userId });
  await putMessage(ctx, {
    id: "msg_1", conversationId: run.id, role: "assistant", author: { type: "bot", botId: bot.id }, createdAt: at, meta: {},
    parts: [
      { type: "tool-computer_exec", toolCallId: "c1", state: "output-denied", input: { command: "rm -rf /srv" }, approval: { id: "a1", approved: false, reason: "too risky" } },
      { type: "tool-computer_exec", toolCallId: "c2", state: "output-error", input: { command: "ls" }, errorText: "No computer." },
    ],
  });
  const tools = withPlainErrors(webhookRunTool(ctx, direct, bot.id, SERVICE_VIEWER, [report(run.id, "msg_1")]));
  const read = (conversationId: string) => tools.read_webhook_run!.execute!({ conversationId } as never, { toolCallId: "t", messages: [], context: {} } as never);
  const result = await read(run.id) as { text: string };
  expect(JSON.parse(result.text)).toEqual([
    { tool: "computer_exec", state: "output-denied", input: { command: "rm -rf /srv" }, denied: "too risky" },
    { tool: "computer_exec", state: "output-error", input: { command: "ls" }, error: "No computer." },
  ]);
  const failure = await read("run_other").then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(ToolError);
  expect(String(failure)).toBe("This webhook run is unavailable.");
});
