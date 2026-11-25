import { describe, expect, it } from "vitest";
import { holderView, humanSpan, isRunning, shutdownCountdown } from "./model.ts";

describe("holderView", () => {
  const convs = new Map([
    ["conv_1", { title: "Launch planning", kind: "direct" }],
    ["conv_run", { title: "Morning brief", kind: "run" }],
  ]);
  it("names chats and runs by their conversation", () => {
    expect(holderView("chat:conv_1", convs)).toEqual({ kind: "Chat", detail: "Launch planning", conversationId: "conv_1" });
    expect(holderView("chat:conv_run", convs)).toMatchObject({ kind: "Run", detail: "Morning brief" });
    expect(holderView("chat:conv_unknown", convs)).toMatchObject({ kind: "Chat", detail: "conv_unknown" });
  });
  it("reads routine, api and unknown holders", () => {
    expect(holderView("routine:run_9")).toEqual({ kind: "Routine run", detail: "run_9" });
    expect(holderView("api:exec").kind).toBe("Command from this page or the API");
    expect(holderView("something-else")).toEqual({ kind: "something-else" });
  });
});

describe("shutdownCountdown", () => {
  it("counts down in m:ss and flags the last minute", () => {
    expect(shutdownCountdown(undefined, 0)).toBeNull();
    expect(shutdownCountdown(548_000, 0)).toEqual({ text: "9:08", soon: false });
    expect(shutdownCountdown(6_759_000, 0)).toEqual({ text: "1:52:39", soon: false });
    expect(shutdownCountdown(59_500, 0)).toEqual({ text: "1:00", soon: true });
    expect(shutdownCountdown(5_000, 0)).toEqual({ text: "0:05", soon: true });
    expect(shutdownCountdown(1_000, 1_000)).toEqual({ text: "due now", soon: true });
  });
});

describe("humanSpan / isRunning", () => {
  it("formats spans coarsely", () => {
    expect(humanSpan(38_000)).toBe("38s");
    expect(humanSpan(252_000)).toBe("4m 12s");
    expect(humanSpan(7_500_000)).toBe("2h 05m");
  });
  it("counts every state that holds a slot", () => {
    expect(["booting", "ready", "busy", "idle", "stopping"].every((state) => isRunning({ state: state as never }))).toBe(true);
    expect(isRunning({ state: "stopped" }) || isRunning({ state: "failed" })).toBe(false);
  });
});
