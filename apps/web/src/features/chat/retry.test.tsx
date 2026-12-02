/**
 * The error banner's Retry sends the failed message again as it was first sent: the same
 * id (so the server takes it once), the same computer choice and the same picked bots.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
  vi.restoreAllMocks();
});

const CONVERSATION = "c_atlas";
const encoder = new TextEncoder();
const sse = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

type ChatBody = { message: { id: string; parts: { type: string; text?: string }[] }; useComputer?: boolean; mentions?: string[] };

/** A stand-in server whose POST /api/chat answers are given by the test, one per request. */
function server(answers: ((body: ChatBody) => Response)[]) {
  const state = { messages: [] as Message[], bodies: [] as ChatBody[] };
  mockApi({
    "GET /api/bots": () => ({ items: fixtureBots }),
    "GET /api/computers": () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}`]: () => fixtureConversations.find((c) => c.id === CONVERSATION),
    [`GET /api/conversations/${CONVERSATION}/messages`]: () => ({ items: state.messages }),
    [`GET /api/conversations/${CONVERSATION}/checkpoints`]: () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}/turn`]: () => ({ active: false }),
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    "POST /api/chat": (body) => {
      const sent = body as ChatBody;
      state.bodies.push(sent);
      return answers[state.bodies.length - 1]!(sent);
    },
  });
  return state;
}

function renderThread() {
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${CONVERSATION}`] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** Picks Juno from the @ list, then sends. The composer has no computer switch: Atlas's computer is always allowed. */
async function sendWithChoices() {
  const box = await screen.findByLabelText("Message Atlas");
  expect(screen.queryByRole("switch", { name: /Use computer/ })).toBeNull();
  await userEvent.type(box, "@j");
  await userEvent.keyboard("{Enter}");
  await userEvent.type(box, "check the deploy{Escape}{Enter}");
}

const user = (clientId: string, text: string): Message => ({
  id: "msg_retry_user", conversationId: CONVERSATION, author: { type: "user" }, role: "user", userId: testAdmin.id,
  parts: [{ type: "text", text }, { type: "data-botyard-client-id", data: clientId }], meta: {}, createdAt: 1,
});

const answered = () => new Response(new ReadableStream({ start(c) { c.enqueue(sse({ type: "start", messageId: "msg_retry_ok" })); c.enqueue(sse({ type: "finish" })); c.close(); } }), {
  headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" },
});

describe("Retry after a failed send", () => {
  it("sends the message again with its id, computer choice and mentions when the server refused it", async () => {
    const state = server([() => apiError(409, "turn_in_progress", "A bot is still answering in this conversation."), answered]);
    renderThread();
    await sendWithChoices();
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(state.bodies).toHaveLength(2));
    const [first, again] = state.bodies;
    expect(first).toMatchObject({ useComputer: true, mentions: ["b_juno"] });
    expect(again).toMatchObject({ useComputer: true, mentions: ["b_juno"] });
    expect(again!.message.id).toBe(first!.message.id);
    expect(again!.message.parts).toEqual(first!.message.parts);
  });

  it("still has the message to send after the failed answer was handed back to history", async () => {
    const state = server([
      (body) => {
        // The server stored the message, then the model failed: an error in the stream, and an incomplete answer stored.
        state.messages.push(user(body.message.id, "check the deploy"), {
          id: "msg_retry_failed", conversationId: CONVERSATION, author: { type: "bot", botId: "b_atlas" }, role: "assistant",
          parts: [{ type: "data-botyard-status", data: { incomplete: true, reason: "error", error: "The model failed." } }], meta: { incomplete: true }, createdAt: 2,
        });
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(sse({ type: "start", messageId: "msg_retry_failed" }));
            c.enqueue(sse({ type: "error", errorText: "The model failed." }));
            c.close();
          },
        }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
      },
      answered,
    ]);
    renderThread();
    await sendWithChoices();
    expect((await screen.findByRole("alert")).textContent).toContain("The model failed.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(state.bodies).toHaveLength(2));
    const [first, again] = state.bodies;
    expect(again).toMatchObject({ useComputer: true, mentions: ["b_juno"], message: { id: first!.message.id } });
  });
});
