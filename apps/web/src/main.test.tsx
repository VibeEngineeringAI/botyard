import { act, screen } from "@testing-library/react";
import ReactDOMClient from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getFetch, setFetch } from "./lib/api.ts";

it("starts the real router on a fixture link before any API call reaches the network", async () => {
  const originalFetch = getFetch();
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected network request"));
  setFetch(network);
  const createRoot = vi.spyOn(ReactDOMClient, "createRoot");
  const container = document.createElement("div");
  container.id = "root";
  document.body.append(container);
  history.replaceState(null, "", "/dev/fixtures?to=/chats");
  try {
    await act(async () => { await import("./main.tsx"); });
    expect(await screen.findByText("Atlas")).toBeTruthy();
    expect(location.pathname).toBe("/chats");
    expect(network).not.toHaveBeenCalled();
  } finally {
    act(() => createRoot.mock.results[0]?.value?.unmount());
    createRoot.mockRestore();
    setFetch(originalFetch);
    container.remove();
    history.replaceState(null, "", "/");
  }
});

it("aborts all conversation list requests when leaving Chats", async () => {
  const { ChatsLayout } = await import("./features/chat/ChatsLayout.tsx");
  const { renderWithProviders } = await import("./test/render.tsx");
  const originalFetch = getFetch();
  const listSignals = new Map<string, AbortSignal | null | undefined>();
  setFetch(async (url, init) => {
    if (!String(url).startsWith("/api/conversations")) return Response.json({ items: [] });
    const signal = init?.signal;
    listSignals.set(String(url), signal);
    return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const app = renderWithProviders(<ChatsLayout />);
  try {
    await vi.waitFor(() => expect([...listSignals.keys()].sort()).toEqual(["/api/conversations", "/api/conversations?kind=bot-dm", "/api/conversations?shared=1"]));
  } finally {
    app.unmount();
    setFetch(originalFetch);
  }
  expect([...listSignals.values()].map((signal) => signal?.aborted)).toEqual([true, true, true]);
});
