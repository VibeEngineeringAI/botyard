import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FrameStreamParser, InputBatcher } from "./frameParser.ts";
import { TakeoverActionContext, TakeoverCard } from "../chat/TakeoverCard.tsx";
import type { ToolView } from "../chat/tools.ts";

afterEach(cleanup);

function encodeFrame(header: Record<string, unknown>, jpeg: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.byteLength + 4 + jpeg.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, h.byteLength, false);
  out.set(h, 4);
  view.setUint32(4 + h.byteLength, jpeg.byteLength, false);
  out.set(jpeg, 8 + h.byteLength);
  return out;
}

describe("FrameStreamParser & InputBatcher", () => {
  it("parses split and merged binary frame chunks incrementally", () => {
    const parser = new FrameStreamParser();
    const f1 = encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1000, mode: "idle", url: "https://example.com" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const f2 = encodeFrame({ seq: 2, w: 1280, h: 800, ts: 2000, mode: "human-control", heartbeat: true }, new Uint8Array(0));

    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    // Feed 5 bytes at a time.
    const parsed = [];
    for (let i = 0; i < combined.byteLength; i += 5) {
      parsed.push(...parser.push(combined.subarray(i, Math.min(combined.byteLength, i + 5))));
    }
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.seq).toBe(1);
    expect(parsed[0]?.jpeg).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(parsed[1]?.seq).toBe(2);
    expect(parsed[1]?.heartbeat).toBe(true);
    expect(parsed[1]?.jpeg).toBeUndefined();
  });

  it("coalesces consecutive mouse moves and flushes batched input", () => {
    vi.useFakeTimers();
    try {
      const batches: unknown[][] = [];
      const batcher = new InputBatcher((events) => batches.push(events), { intervalMs: 40 });
      batcher.enqueue({ t: "move", x: 0.1, y: 0.1 });
      batcher.enqueue({ t: "move", x: 0.2, y: 0.2 });
      batcher.enqueue({ t: "move", x: 0.3, y: 0.3 });
      batcher.enqueue({ t: "down", b: 0, x: 0.3, y: 0.3 });
      batcher.enqueue({ t: "move", x: 0.4, y: 0.4 });
      vi.advanceTimersByTime(45);

      expect(batches).toHaveLength(1);
      expect(batches[0]).toEqual([
        { t: "move", x: 0.3, y: 0.3 },
        { t: "down", b: 0, x: 0.3, y: 0.3 },
        { t: "move", x: 0.4, y: 0.4 },
      ]);
      batcher.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TakeoverCard", () => {
  it("shows authoritative browser-reported origin (ignoring bot input URL), warns about passwords, and binds consent on click", () => {
    const onOpen = vi.fn();
    const view: ToolView = {
      kind: "takeover",
      name: "request_human_takeover",
      toolCallId: "tc-1",
      state: "output-available",
      input: {
        reason: "login",
        message: "Please sign in to your account",
        // Spoofed bot input must be ignored:
        origin: "https://trusted-bank.example",
        url: "https://trusted-bank.example/login",
      },
      output: {
        requestId: "tkv_1",
        status: "pending",
        reason: "login",
        message: "Please sign in to your account",
        origin: "https://actual-origin.example",
        url: "https://actual-origin.example/auth",
        targetId: "tgt-42",
      },
    };

    render(
      <TakeoverActionContext.Provider value={{ canTakeControl: true, openBrowserTakeover: onOpen }}>
        <TakeoverCard view={view} botName="Atlas" />
      </TakeoverActionContext.Provider>,
    );

    expect(screen.getByText("https://actual-origin.example")).toBeTruthy();
    expect(screen.queryByText("https://trusted-bank.example")).toBeNull();
    expect(screen.getByText(/Botyard never asks for passwords in chat/i)).toBeTruthy();
    expect(screen.getByText(/model provider/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(onOpen).toHaveBeenCalledWith({
      expectedOrigin: "https://actual-origin.example",
      expectedTargetId: "tgt-42",
    });
  });
});
