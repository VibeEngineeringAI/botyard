import { describe, expect, it } from "vitest";
import { holderView, humanSpan, isRunning, phaseLabel, shutdownCountdown, unlabelledChatIds } from "./model.ts";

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
    expect(holderView("api:workspace").kind).toBe("Terminal or file transfer");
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

describe("lease labels", () => {
  it("uses the server's holderLabel when the conversation is not known", () => {
    expect(holderView("chat:conv_9", new Map(), "Quarterly plan")).toMatchObject({ kind: "Chat", detail: "Quarterly plan", conversationId: "conv_9" });
    expect(holderView("routine:run_1", new Map(), "Morning brief")).toEqual({ kind: "Routine run", detail: "Morning brief" });
  });
  it("only looks up chat leases without a label", () => {
    const lease = (holder: string, holderLabel?: string) => ({ id: holder, holder, holderLabel, acquiredAt: 0, expiresAt: 0 });
    expect(unlabelledChatIds([{ leases: [lease("chat:a", "A"), lease("chat:b"), lease("chat:b"), lease("routine:r"), lease("chat:")] }])).toEqual(["b"]);
  });
  it("reads phases", () => {
    expect(phaseLabel("restoring")).toBe("Restoring");
    expect(phaseLabel("snapshot-upload")).toBe("Snapshot upload");
  });
});
