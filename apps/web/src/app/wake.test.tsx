import { act, render, screen, waitFor } from "@testing-library/react";
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vitest";
import { fixtureFetch } from "../dev/fixtures.ts";
import { setFetch } from "../lib/api.ts";
import { dispatchWorkspaceEvent } from "../lib/events.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { resetFetch } from "../test/mockApi.ts";
import { ToastProvider } from "../ui/index.ts";
import { router as appRouter } from "./router.tsx";

afterEach(resetFetch);

// Readiness only: the first render waits on lazy route chunks, which can take
// over the default 1s under suite load. The signal assertions keep their defaults.
const ROUTE_READY = { timeout: 4_000 };

it.each([false, true])("counts chat thread requests on paired focus and wake signals (native=%s)", async (native) => {
  let resume: (() => void) | undefined;
  if (native) {
    const App = {
      addListener(event: string, cb: () => void) {
        if (event === "resume") resume = cb;
        return { remove() {} };
      },
    };
    vi.stubGlobal("Capacitor", { Plugins: { App } });
  }
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let handshake: Promise<void> | undefined;
  const requests: URL[] = [];
  setFetch(async (input, init) => {
    const url = new URL(String(input), location.href);
    requests.push(url);
    if (url.pathname.endsWith("/browser/stream")) return new Response(new ReadableStream());
    if (url.pathname !== "/api/events") return fixtureFetch(input, init);
    await handshake;
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    }));
  });
  const oldVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  function visibility(state: "hidden" | "visible") {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
    focusManager.setFocused(state === "visible");
  }
  const client = createQueryClient();
  const router = createRouter({
    routeTree: appRouter.routeTree,
    history: createMemoryHistory({ initialEntries: ["/chats/c_atlas"] }),
  });
  const { unmount } = render(
    <QueryClientProvider client={client}><ToastProvider><RouterProvider router={router} /></ToastProvider></QueryClientProvider>,
  );
  try {
    await screen.findAllByRole("article", { name: "Atlas said" }, ROUTE_READY);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    // The preview closes its stream in the background and opens one on every wake,
    // even when the event connection is healthy. Wait for the lazy preview first.
    await waitFor(() => expect(requests.some((url) => url.pathname.endsWith("/browser/stream"))).toBe(true), ROUTE_READY);
    const listed = () => requests.filter((url) => url.pathname === "/api/conversations").length;
    const paths = (start: number) => requests.slice(start).map((url) => url.pathname + url.search).sort();
    // A reconnect refreshes what the first load asked for, except the newest checkpoint: the
    // conversation names none. The one-time read receipt is also not a refresh.
    const refresh = paths(0).filter((path) => !path.includes("/checkpoints") && !path.endsWith("/read"));
    const preview = refresh.filter((path) => path.includes("/browser/stream"));
    expect(preview).toHaveLength(1);
    const before = listed();
    act(() => {
      dispatchWorkspaceEvent({ type: "message.created", conversationId: "c_atlas", messageId: "m1" });
      dispatchWorkspaceEvent({ type: "conversation.changed", conversationId: "c_atlas" });
    });
    await waitFor(() => expect(listed()).toBeGreaterThan(before));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const baseline = requests.length;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await act(async () => visibility("hidden"));
    clock.mockReturnValue(now + 40_000);
    await act(async () => stream.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n")));
    clock.mockReturnValue(now + 60_000);
    let finishHandshake!: () => void;
    handshake = new Promise<void>((resolve) => { finishHandshake = resolve; });
    await act(async () => resume?.());
    // Visibility can arrive while the native reconnect is still waiting on headers.
    await act(async () => visibility("visible"));
    await act(async () => finishHandshake());
    expect(paths(baseline)).toEqual(native ? refresh : preview);

    // Past the heartbeat deadline the web also reconnects and refreshes exactly once.
    const next = requests.length;
    await act(async () => visibility("hidden"));
    clock.mockReturnValue(now + 110_000);
    await act(async () => visibility("visible"));
    await act(async () => resume?.());
    expect(paths(next)).toEqual(refresh);
  } finally {
    unmount();
    if (oldVisibility) Object.defineProperty(document, "visibilityState", oldVisibility);
    else Reflect.deleteProperty(document, "visibilityState");
    focusManager.setFocused(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    client.clear();
  }
}, 10_000);
