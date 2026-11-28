import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Signing from "./signing.ts";

// Each buildCurl call waits for the test to settle it, so a slow or failed signing can be held open.
type Pending = { secret?: string; resolve: (cmd: string) => void; reject: (e: Error) => void };
const pending: Pending[] = [];
vi.mock("./signing.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Signing>()),
  buildCurl: (o: { secret?: string }) => new Promise<string>((resolve, reject) => pending.push({ secret: o.secret, resolve, reject })),
}));
const { CurlExample } = await import("./CurlExample.tsx");

const props = {
  url: "http://localhost:8802/hooks/hook_1",
  signature: { scheme: "github" as const, toleranceSeconds: 300 },
  idempotency: { source: "header" as const },
};
const block = () => screen.getByLabelText("Example curl command").textContent;
const copy = () => screen.queryByRole("button", { name: "Copy curl command" });
const last = () => pending[pending.length - 1]!;

afterEach(() => {
  pending.length = 0;
  vi.useRealTimers();
});

describe("CurlExample", () => {
  it("offers no command while a new one is being signed", async () => {
    const view = render(<CurlExample {...props} secret="whsec_a_synthetic" />);
    await act(async () => last().resolve("curl signed-with-a"));
    expect(block()).toBe("curl signed-with-a");
    expect(copy()).toBeTruthy();

    view.rerender(<CurlExample {...props} secret="whsec_b_synthetic" />);
    expect(last().secret).toBe("whsec_b_synthetic");
    expect(block()).toBe("…");
    expect(copy()).toBeNull();

    await act(async () => last().resolve("curl signed-with-b"));
    expect(block()).toBe("curl signed-with-b");
    expect(copy()).toBeTruthy();
  });

  it("drops the previous command when signing fails", async () => {
    const view = render(<CurlExample {...props} secret="whsec_a_synthetic" />);
    await act(async () => last().resolve("curl signed-with-a"));
    expect(copy()).toBeTruthy();
    view.rerender(<CurlExample {...props} secret="whsec_b_synthetic" />);
    await act(async () => last().reject(new Error("no Web Crypto")));
    expect(block()).toContain("can't compute signatures");
    expect(copy()).toBeNull();
  });

  it("ignores a late result built for earlier inputs", async () => {
    const view = render(<CurlExample {...props} secret="whsec_a_synthetic" />);
    const first = last();
    view.rerender(<CurlExample {...props} secret="whsec_b_synthetic" />);
    await act(async () => first.resolve("curl signed-with-a"));
    expect(block()).toBe("…");
    expect(copy()).toBeNull();
  });

  it("stops offering a Stripe command once its timestamp is too old, and signs again on request", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<CurlExample {...props} signature={{ scheme: "stripe", toleranceSeconds: 60 }} idempotency={{ source: "json-path", jsonPath: "id" }} secret="whsec_a_synthetic" />);
    await act(async () => last().resolve("curl stripe-t1"));
    expect(copy()).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(copy()).toBeNull();
    expect(block()).toContain("has expired");
    const before = pending.length;
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Sign again" }));
    await waitFor(() => expect(pending.length).toBe(before + 1));
    await act(async () => last().resolve("curl stripe-t2"));
    expect(block()).toBe("curl stripe-t2");
    expect(copy()).toBeTruthy();
  });
});
