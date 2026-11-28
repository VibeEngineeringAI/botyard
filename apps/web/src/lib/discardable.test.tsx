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

/** A hook whose `prepare` is held until the test resolves or rejects it. */
function setupPrepared() {
  const sent: [string, string][] = [];
  const errors: string[] = [];
  const prepared: string[] = [];
  let resolve!: (v: string) => void;
  let reject!: (e: Error) => void;
  const gate = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  gate.catch(() => {});
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(
    () =>
      useDiscardableMutation({
        prepare: async (v: string) => {
          prepared.push(v);
          return gate;
        },
        mutationFn: async (v: string, p: string) => void sent.push([v, p]),
        onError: (e) => void errors.push(e.message),
      }),
    { wrapper },
  );
  const settled = () => waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
  return { sent, errors, prepared, result, settled, resolve, reject };
}

describe("useDiscardableMutation prepare", () => {
  it("runs prepare and passes its result to mutationFn", async () => {
    const { sent, prepared, result, settled, resolve } = setupPrepared();
    act(() => void result.current.mutate("atlas"));
    await waitFor(() => expect(prepared).toEqual(["atlas"]));
    await act(async () => resolve("read"));
    await settled();
    expect(sent).toEqual([["atlas", "read"]]);
  });

  it("is not sending while prepare runs, and is while the request is out", async () => {
    let finish!: () => void;
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    let release!: (v: string) => void;
    const gate = new Promise<string>((r) => (release = r));
    const { result } = renderHook(
      () =>
        useDiscardableMutation({
          prepare: () => gate,
          mutationFn: () => new Promise<void>((r) => (finish = r)),
        }),
      { wrapper },
    );
    act(() => void result.current.mutate("atlas"));
    await waitFor(() => expect(result.current.isPending).toBe(true));
    expect(result.current.isSending).toBe(false);
    await act(async () => release("read"));
    await waitFor(() => expect(result.current.isSending).toBe(true));
    await act(async () => finish());
    await waitFor(() => expect(result.current.isSending).toBe(false));
  });

  it("discarded while prepare runs: mutationFn is never called and onError is not called", async () => {
    const { sent, errors, prepared, result, settled, resolve } = setupPrepared();
    act(() => void result.current.mutate("atlas"));
    await waitFor(() => expect(prepared).toEqual(["atlas"]));
    act(() => void expect(result.current.discard()).toBe("discarded"));
    await act(async () => resolve("read"));
    await settled();
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("discarded while prepare runs and prepare then rejects: onError is not called", async () => {
    const { sent, errors, prepared, result, settled, reject } = setupPrepared();
    const callErrors: string[] = [];
    act(() => void result.current.mutate("atlas", { onError: (e) => void callErrors.push(e.message) }));
    await waitFor(() => expect(prepared).toEqual(["atlas"]));
    act(() => void expect(result.current.discard()).toBe("discarded"));
    await act(async () => reject(new Error("Couldn't read the installs.")));
    await settled();
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    expect(callErrors).toEqual([]);
  });

  it("a handle discarded while prepare runs says discarded", async () => {
    const { sent, prepared, result, settled, resolve } = setupPrepared();
    let a!: CallHandle;
    act(() => void (a = result.current.mutate("atlas")));
    await waitFor(() => expect(prepared).toEqual(["atlas"]));
    expect(a.discard()).toBe("discarded");
    expect(a.discard()).toBe("idle");
    await act(async () => resolve("read"));
    await settled();
    expect(sent).toEqual([]);
  });

  it("prepare rejecting on its own still reports the error", async () => {
    const { sent, errors, result, prepared, settled, reject } = setupPrepared();
    act(() => void result.current.mutate("atlas"));
    await waitFor(() => expect(prepared).toEqual(["atlas"]));
    await act(async () => reject(new Error("Couldn't read the installs.")));
    await settled();
    expect(sent).toEqual([]);
    expect(errors).toEqual(["Couldn't read the installs."]);
  });
});
