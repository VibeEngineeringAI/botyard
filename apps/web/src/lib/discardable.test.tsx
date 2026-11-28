import { act, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useDiscardableMutation, type CallHandle } from "./discardable.ts";

afterEach(() => onlineManager.setOnline(true));

function setup() {
  const sent: string[] = [];
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useDiscardableMutation({ mutationFn: async (v: string) => void sent.push(v) }), { wrapper });
  const settled = () => waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
  return { sent, result, settled };
}

describe("useDiscardableMutation call handles", () => {
  it("takes back one waiting call and leaves the other", async () => {
    const { sent, result, settled } = setup();
    act(() => onlineManager.setOnline(false));
    let a!: CallHandle;
    act(() => {
      a = result.current.mutate("atlas");
      result.current.mutate("quill");
    });
    expect(a.discard()).toBe("discarded");
    expect(a.discard()).toBe("idle");
    await act(async () => onlineManager.setOnline(true));
    await settled();
    expect(sent).toEqual(["quill"]);
  });

  it("says a sent call is too late, then over", async () => {
    const { sent, result, settled } = setup();
    let a!: CallHandle;
    act(() => void (a = result.current.mutate("atlas")));
    await waitFor(() => expect(sent).toEqual(["atlas"]));
    await settled();
    expect(a.discard()).toBe("idle");
  });

  it("calls onPause once when a call starts offline, with a handle that takes it back", async () => {
    const { sent, result, settled } = setup();
    const paused: CallHandle[] = [];
    act(() => onlineManager.setOnline(false));
    act(() => void result.current.mutate("atlas", { onPause: (h) => paused.push(h) }));
    expect(paused).toHaveLength(1);
    act(() => void result.current.mutate("quill", { onPause: (h) => paused.push(h) }));
    expect(paused).toHaveLength(2);
    expect(paused[0]!.discard()).toBe("discarded");
    await act(async () => onlineManager.setOnline(true));
    await settled();
    expect(sent).toEqual(["quill"]);
    expect(paused).toHaveLength(2);
  });

  it("does not call onPause for a call sent online", async () => {
    const { sent, result, settled } = setup();
    let paused = 0;
    act(() => void result.current.mutate("atlas", { onPause: () => paused++ }));
    await settled();
    expect(sent).toEqual(["atlas"]);
    expect(paused).toBe(0);
  });
});
