/**
 * The chat stream is a view of a turn that runs on the server. These tests
 * drop, silence and suspend that stream and check the chat carries on: no
 * error, the bot still at work, the stored answer shown when it arrives, and a
 * Stop button that asks the server rather than closing a connection.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message, WorkspaceEvent } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { applyEventToCache, dispatchWorkspaceEvent, resetWorkingBots } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { STREAM_SILENCE_MS, watchFetch, type StreamWatch } from "./streamWatch.ts";
import { MessageView, type MessageViewProps } from "./MessageView.tsx";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

const CONVERSATION = "c_atlas";
const BOT = "b_atlas";
const ANSWER_ID = "msg_answer";
const encoder = new TextEncoder();
const sse = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

/** A stand-in server: stored messages, whether a turn runs, and a chat stream the test drives by hand. */
function server() {
  const state = {
    messages: [] as Message[],
    turn: { active: false } as { active: boolean; botId?: string },
    stream: undefined as ReadableStreamDefaultController<Uint8Array> | undefined,
    /** What POST /api/chat does instead of answering, when set. */
    chat: undefined as undefined | (() => Response | never),
    stops: 0,
    /** The phone has no connection: questions to the server fail. */
    offline: false,
  };
  const storeUser = (clientId: string, text: string) =>
    state.messages.push({
      id: `msg_user_${state.messages.length}`,
      conversationId: CONVERSATION,
      author: { type: "user" },
      role: "user",
      userId: testAdmin.id,
      parts: [{ type: "text", text }, { type: "data-botyard-client-id", data: clientId }],
      meta: {},
      createdAt: Date.now(),
    });
  const api = mockApi({
    "GET /api/bots": () => ({ items: fixtureBots }),
    "GET /api/computers": () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}`]: () => fixtureConversations.find((c) => c.id === CONVERSATION),
    [`GET /api/conversations/${CONVERSATION}/messages`]: () => ({ items: state.messages }),
    [`GET /api/conversations/${CONVERSATION}/checkpoints`]: () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}/turn`]: () => {
      if (state.offline) throw new TypeError("Load failed");
      return state.turn;
    },
    [`POST /api/conversations/${CONVERSATION}/stop`]: () => {
      state.stops++;
      return { stopped: state.turn.active };
    },
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    "POST /api/chat": (body) => {
      if (state.chat) return state.chat();
      const sent = body as { message: { id: string; parts: { text: string }[] } };
      storeUser(sent.message.id, sent.message.parts[0]!.text);
      state.turn = { active: true, botId: BOT };
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (state.stream = controller) });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
    },
  });
  return {
    state,
    api,
    storeUser,
    /** The first bytes of an answer: the bot starts writing and calls a tool that takes a while. */
    begin() {
      state.stream!.enqueue(encoder.encode(": stream-open\n\n"));
      state.stream!.enqueue(sse({ type: "start", messageId: ANSWER_ID, messageMetadata: { botId: BOT, createdAt: Date.now() } }));
      state.stream!.enqueue(sse({ type: "text-start", id: "t" }));
      state.stream!.enqueue(sse({ type: "text-delta", id: "t", delta: "Running the long command now." }));
    },
    /** The turn finishes on the server, whoever is or is not reading. */
    finish(text = "The chart is ready: 42 rows plotted.") {
      state.messages.push({
        id: ANSWER_ID,
        conversationId: CONVERSATION,
        author: { type: "bot", botId: BOT },
        role: "assistant",
        parts: [{ type: "text", text }],
        meta: {},
        createdAt: Date.now(),
      });
      state.turn = { active: false };
    },
  };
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
  /** A live event, as the app shell's event stream delivers it. */
  const event = (e: WorkspaceEvent) =>
    act(() => {
      dispatchWorkspaceEvent(e);
      applyEventToCache(client, e);
    });
  return { client, event };
}

async function say(text: string) {
  const box = await screen.findByLabelText("Message Atlas");
  await userEvent.type(box, `${text}{Enter}`);
}

const stopButtons = () => screen.queryAllByRole("button", { name: "Stop" });
/** The row under the thread that says a bot is at work (the composer has a hint of its own with other words). */
const working = () => screen.queryAllByRole("status").find((el) => el.textContent?.trim() === "Atlas is working…") ?? null;

describe("a chat stream that is lost", () => {
  it("shows no error, keeps the bot at work, and shows the stored answer when the turn finishes", async () => {
    const srv = server();
    const { event } = renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(srv.state.stream).toBeDefined());
    act(() => srv.begin());
    await screen.findByText("Running the long command now.");

    // The phone's browser drops the connection while the command runs.
    act(() => srv.state.stream!.error(new TypeError("Load failed")));

    await waitFor(() => expect(working()).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    // What was written so far stays, and the turn can still be stopped.
    expect(screen.getByText("Running the long command now.")).toBeTruthy();
    expect(stopButtons().length).toBeGreaterThan(0);

    act(() => srv.finish());
    await event({ type: "message.created", conversationId: CONVERSATION, messageId: ANSWER_ID });
    await event({ type: "bot.working", conversationId: CONVERSATION, botId: BOT, active: false });

    await screen.findByText("The chart is ready: 42 rows plotted.");
    await waitFor(() => expect(working()).toBeNull());
    expect(screen.queryByText("Running the long command now.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stopButtons()).toHaveLength(0);
    expect(screen.getAllByRole("article", { name: "Atlas said" })).toHaveLength(1);
  });

  it("keeps showing the bot at work while the phone is offline, until the server can be asked", async () => {
    const srv = server();
    const { client } = renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(srv.state.stream).toBeDefined());
    act(() => srv.begin());
    await screen.findByText("Running the long command now.");

    srv.state.offline = true;
    act(() => srv.state.stream!.error(new TypeError("Load failed")));
    await waitFor(() => expect(working()).toBeTruthy());
    // Nothing can be learned from the server, and the chat still does not call the turn failed or over.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(working()).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stopButtons().length).toBeGreaterThan(0);

    // Back online after the turn finished: the server's account replaces the assumption.
    srv.state.offline = false;
    srv.finish();
    await act(() => client.invalidateQueries());
    await screen.findByText("The chart is ready: 42 rows plotted.");
    await waitFor(() => expect(working()).toBeNull());
    expect(stopButtons()).toHaveLength(0);
  });

  it("finds the finished answer when the tab comes back to the foreground", async () => {
    const srv = server();
    renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(srv.state.stream).toBeDefined());
    act(() => srv.begin());
    await screen.findByText("Running the long command now.");

    // The phone is locked: the tab is suspended with its stream, which will never deliver again,
    // and the live events are lost too. The turn finishes meanwhile.
    const realNow = Date.now.bind(Date);
    let away = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + away);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    srv.finish();
    away = 10 * 60_000;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));

    await screen.findByText("The chart is ready: 42 rows plotted.");
    await waitFor(() => expect(stopButtons()).toHaveLength(0));
    expect(working()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Running the long command now.")).toBeNull();
    // Giving up on the dead stream closed a connection; it did not ask the server to stop anything.
    expect(srv.state.stops).toBe(0);
  });

  it("gives up on a stream that has gone silent, and the turn carries on", async () => {
    const srv = server();
    renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(srv.state.stream).toBeDefined());
    act(() => srv.begin());
    await screen.findByText("Running the long command now.");

    // No bytes and no keep-alive for longer than the server ever stays quiet.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + STREAM_SILENCE_MS + 1_000);
    act(() => void window.dispatchEvent(new Event("online")));

    await waitFor(() => expect(working()).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Running the long command now.")).toBeTruthy();
    expect(srv.state.stops).toBe(0);
  });

  it("clears the error once the server turns out to have the message, when the connection failed before any response", async () => {
    const srv = server();
    // The request reaches the server and the turn starts, but the response never makes it back.
    srv.state.chat = () => {
      srv.state.turn = { active: true, botId: BOT };
      throw new TypeError("Load failed");
    };
    const original = srv.api.fetch.getMockImplementation()!;
    srv.api.fetch.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/chat")) {
        const sent = JSON.parse(String(init!.body)) as { message: { id: string; parts: { text: string }[] } };
        srv.storeUser(sent.message.id, sent.message.parts[0]!.text);
      }
      return original(input, init);
    });
    renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(working()).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("chart the sales data")).toHaveLength(1);
  });

  it("still shows an error when the message never reached the server", async () => {
    const srv = server();
    srv.state.chat = () => {
      throw new TypeError("Failed to fetch");
    };
    renderThread();
    await say("chart the sales data");
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't reach the Botyard server");
    expect(working()).toBeNull();
  });

  it("still shows an error the server answered with", async () => {
    const srv = server();
    srv.state.chat = () => apiError(409, "turn_in_progress", "A bot is still answering in this conversation. Try again when it has finished.");
    renderThread();
    await say("chart the sales data");
    expect((await screen.findByRole("alert")).textContent).toContain("A bot is still answering in this chat");
  });
});

describe("the Stop button", () => {
  it("asks the server to stop the turn and leaves the connection to the server", async () => {
    const srv = server();
    const { event } = renderThread();
    await say("chart the sales data");
    await waitFor(() => expect(srv.state.stream).toBeDefined());
    act(() => srv.begin());
    await screen.findByText("Running the long command now.");

    await userEvent.click(stopButtons()[0]!);
    await waitFor(() => expect(srv.state.stops).toBe(1));
    expect(srv.api.writes().map((call) => call.path)).toContain(`/api/conversations/${CONVERSATION}/stop`);

    // The server ends the stream itself and stores what was written.
    act(() => {
      srv.state.stream!.enqueue(sse({ type: "abort" }));
      srv.finish("Running the long command now.");
    });
    await event({ type: "bot.working", conversationId: CONVERSATION, botId: BOT, active: false });
    act(() => srv.state.stream!.close());
    await waitFor(() => expect(stopButtons()).toHaveLength(0));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stops a turn another device started", async () => {
    const srv = server();
    srv.storeUser("sent-from-the-laptop", "chart the sales data");
    srv.state.turn = { active: true, botId: BOT };
    renderThread();

    // Nothing was sent from here, yet the bot shows as working and can be stopped.
    await waitFor(() => expect(working()).toBeTruthy());
    await userEvent.click(stopButtons()[0]!);
    await waitFor(() => expect(srv.state.stops).toBe(1));
  });
});

describe("watchFetch", () => {
  const collect = () => {
    const seen: StreamWatch[] = [];
    return { seen, onRequest: (watch: StreamWatch) => void seen.push(watch) };
  };

  it("follows a stream from open to its clean end, counting keep-alive comments as activity", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const { seen, onRequest } = collect();
    const fetcher = watchFetch(async () => new Response(new ReadableStream({ start: (c) => void (body = c) })), onRequest);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const res = await fetcher("http://test/api/chat");
    expect(seen[0]).toMatchObject({ state: "open", opened: true, startedAt: 1_000 });
    const reader = res.body!.getReader();
    now.mockReturnValue(16_000);
    body.enqueue(encoder.encode(": keep-alive\n\n"));
    await reader.read();
    expect(seen[0]!.lastActivity).toBe(16_000);
    body.close();
    await reader.read();
    expect(seen[0]!.state).toBe("ended");
  });

  it("tells a connection that broke from a server that refused", async () => {
    const { seen, onRequest } = collect();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const broke = watchFetch(async () => new Response(new ReadableStream({ start: (c) => void (body = c) })), onRequest);
    const reader = (await broke("http://test/api/chat")).body!.getReader();
    body.error(new TypeError("Load failed"));
    await expect(reader.read()).rejects.toThrow("Load failed");
    expect(seen[0]).toMatchObject({ state: "broken", opened: true });

    const refused = watchFetch(async () => apiError(409, "turn_in_progress", "busy"), onRequest);
    expect((await refused("http://test/api/chat")).status).toBe(409);
    expect(seen[1]).toMatchObject({ state: "refused", opened: false });

    const unreachable = watchFetch(async () => {
      throw new TypeError("Failed to fetch");
    }, onRequest);
    await expect(unreachable("http://test/api/chat")).rejects.toThrow("Failed to fetch");
    expect(seen[2]).toMatchObject({ state: "broken", opened: false });
  });
});

it("renders only the streaming bot message on a text delta", async () => {
  // Instrument the component inside React.memo so bailouts do not count as renders.
  const renders = vi.spyOn(MessageView as unknown as { type: (props: MessageViewProps) => unknown }, "type");
  const srv = server();
  for (let i = 0; i < 26; i++) {
    srv.state.messages.push({
      id: `stored_${i}`, conversationId: CONVERSATION, role: "assistant", author: { type: "bot", botId: BOT },
      parts: [{ type: "text", text: `Earlier reply ${i}` }], meta: {}, createdAt: i + 1,
    });
  }
  const { client } = renderThread();
  const inbox = qk.conversations.inbox("personal");
  client.setQueryData(inbox, { pages: [{ items: [] }], pageParams: [undefined] });
  await screen.findByText("Earlier reply 25");
  await say("continue");
  await waitFor(() => expect(srv.state.stream).toBeDefined());
  act(() => srv.begin());
  await screen.findByText("Running the long command now.");
  expect(screen.queryByText("Atlas replied")).toBeNull();
  renders.mockClear();
  act(() => srv.state.stream!.enqueue(sse({ type: "text-delta", id: "t", delta: " Still running." })));
  await screen.findByText("Running the long command now. Still running.");
  const botRenders = renders.mock.calls.filter(([props]) => props.message.role === "assistant");
  expect(botRenders).toHaveLength(1);
  expect(botRenders[0]![0].message.id).toBe(ANSWER_ID);

  // Deliver each token in its own React update, one millisecond apart.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  renders.mockClear();
  try {
    for (let i = 0; i < 200; i++) {
      await act(async () => {
        srv.state.stream!.enqueue(sse({ type: "text-delta", id: "t", delta: "x" }));
        await vi.advanceTimersByTimeAsync(1);
      });
    }
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(screen.getByText(`Running the long command now. Still running.${"x".repeat(200)}`)).toBeTruthy();
    const burst = renders.mock.calls.filter(([props]) => props.message.role === "assistant");
    expect(burst.length).toBeGreaterThan(0);
    expect(burst.length).toBeLessThanOrEqual(5);
    expect(burst.every(([props]) => props.message.id === ANSWER_ID)).toBe(true);
  } finally {
    vi.useRealTimers();
  }

  srv.finish();
  await act(async () => srv.state.stream!.close());
  await screen.findByText("The chart is ready: 42 rows plotted.");
  await screen.findByText("Atlas replied");
  // No live events here, so the list's newest page is refreshed in their place; it is not on screen, so nothing is fetched.
  expect(srv.api.calls.filter((call) => call.method === "GET" && call.path === "/api/conversations")).toEqual([]);
});
