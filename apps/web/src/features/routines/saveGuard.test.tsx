import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useSaveGuard } from "./saveGuard.ts";

/**
 * A Create button wired as the routine and webhook editors wire theirs, including the render-time
 * `isPending` check they used to rely on. `sent` lists each press that got past `check`, that is, each
 * request that would go out. Requests answer when the test calls `answerAll()`, or the oldest fails with `fail()`.
 */
function setup() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const sent: number[] = [];
  const waiting: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const { result } = renderHook(
    () => {
      const guard = useSaveGuard();
      const save = useMutation({
        networkMode: "always",
        mutationFn: async (press: number) => {
          guard.check(press);
          sent.push(press);
          await new Promise<void>((resolve, reject) => waiting.push({ resolve, reject }));
        },
        onError: () => guard.failed(),
      });
      const submit = () => {
        if (save.isPending) return;
        const press = guard.press(true);
        if (press !== undefined) save.mutate(press);
      };
      return { submit };
    },
    { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  );
  const settled = () => waitFor(() => expect(client.getMutationCache().getAll().every((m) => m.state.status !== "pending")).toBe(true));
  return {
    sent,
    mutations: () => client.getMutationCache().getAll(),
    // Captured once: every call below uses the handler of the first render, as two presses do before React re-renders.
    submit: result.current.submit,
    answerAll: () => waiting.splice(0).forEach((w) => w.resolve()),
    fail: () => waiting.shift()!.reject(new Error("No connection.")),
    settled,
  };
}

const microtasks = async (until: () => boolean) => {
  for (let i = 0; i < 1000 && !until(); i++) await Promise.resolve();
};

describe("useSaveGuard: one Create per form", () => {
  it("refuses a second press made before the form re-rendered, while the first Create is on the wire", async () => {
    const t = setup();
    t.submit();
    await microtasks(() => t.sent.length > 0);
    expect(t.sent).toEqual([1]);
    // The handler still sees `isPending` false: only the guard stops this press.
    t.submit();
    await microtasks(() => t.sent.length > 1);
    t.answerAll();
    await t.settled();

    expect(t.sent).toEqual([1]);
    expect(t.mutations()).toHaveLength(1);
  });

  it("two presses in the same tick start one Create, the first, with nothing dropped as superseded", async () => {
    const t = setup();
    t.submit();
    t.submit();
    await microtasks(() => t.sent.length > 0);
    t.answerAll();
    await t.settled();

    expect(t.sent).toEqual([1]);
    expect(t.mutations().map((m) => m.state.status)).toEqual(["success"]);
  });

  it("lets Create be pressed again once the first has failed", async () => {
    const t = setup();
    t.submit();
    await microtasks(() => t.sent.length > 0);
    t.fail();
    await t.settled();
    t.submit();
    await microtasks(() => t.sent.length > 1);
    t.answerAll();
    await t.settled();

    expect(t.sent).toEqual([1, 2]);
  });
});
