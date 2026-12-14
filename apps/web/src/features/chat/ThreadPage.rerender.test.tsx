/**
 * A streaming answer re-renders the thread many times a second. The header, the side panel (which
 * may hold a live browser screen) and the composer have nothing to redraw then, and must not.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { ThreadPage } from "./ThreadPage.tsx";

const drawn = vi.hoisted(() => ({ header: 0, panel: 0 }));

// The header asks for the "Summarise now" action once per render; the panel is counted where it is drawn.
vi.mock("./checkpoints.tsx", async (importOriginal) => {
  const real = await importOriginal<typeof import("./checkpoints.tsx")>();
  return {
    ...real,
    useCompactNow: (...args: Parameters<typeof real.useCompactNow>) => {
      drawn.header++;
      return real.useCompactNow(...args);
    },
  };
});
vi.mock("./SidePanel.tsx", async (importOriginal) => {
  const real = await importOriginal<typeof import("./SidePanel.tsx")>();
  return {
    ...real,
    DirectPanel: (props: Parameters<typeof real.DirectPanel>[0]) => {
      drawn.panel++;
      return <real.DirectPanel {...props} />;
    },
  };
});

const CONVERSATION = "c_atlas";
const BOT = "b_atlas";
const encoder = new TextEncoder();
const sse = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

beforeEach(() => {
  // Wide enough for the details panel to sit beside the thread.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  resetFetch();
  resetWorkingBots();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("does not redraw the header, the side panel or the composer for streamed chunks", async () => {
  const state = { messages: [] as Message[], stream: undefined as ReadableStreamDefaultController<Uint8Array> | undefined, turn: { active: false } as { active: boolean; botId?: string } };
  mockApi({
    "GET /api/bots": () => ({ items: fixtureBots }),
    "GET /api/computers": () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}`]: () => fixtureConversations.find((c) => c.id === CONVERSATION),
    [`GET /api/conversations/${CONVERSATION}/messages`]: () => ({ items: state.messages }),
    [`GET /api/conversations/${CONVERSATION}/checkpoints`]: () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}/turn`]: () => state.turn,
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    "POST /api/chat": () => {
      state.turn = { active: true, botId: BOT };
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (state.stream = controller) });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
    },
  });
  const composer = vi.spyOn(Composer as unknown as { type: (props: ComposerProps) => unknown }, "type");
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${CONVERSATION}`] }) });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await userEvent.type(await screen.findByLabelText("Message Atlas"), "hello{Enter}");
  await waitFor(() => expect(state.stream).toBeDefined());
  act(() => {
    state.stream!.enqueue(sse({ type: "start", messageId: "msg_answer", messageMetadata: { botId: BOT, createdAt: Date.now() } }));
    state.stream!.enqueue(sse({ type: "text-start", id: "t" }));
    state.stream!.enqueue(sse({ type: "text-delta", id: "t", delta: "Working on it." }));
  });
  await screen.findByText("Working on it.");
  expect(drawn.header).toBeGreaterThan(0);
  expect(drawn.panel).toBeGreaterThan(0);

  drawn.header = 0;
  drawn.panel = 0;
  composer.mockClear();
  let text = "Working on it.";
  for (let i = 0; i < 10; i++) {
    text += ` Step ${i}.`;
    await act(async () => {
      state.stream!.enqueue(sse({ type: "text-delta", id: "t", delta: ` Step ${i}.` }));
      await new Promise((r) => setTimeout(r, 60));
    });
  }
  await screen.findByText(text);
  expect(drawn.header).toBe(0);
  expect(drawn.panel).toBe(0);
  expect(composer).not.toHaveBeenCalled();
});
