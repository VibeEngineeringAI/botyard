import { describe, expect, it, vi } from "vitest";
import { createTurnTracker } from "./turnTracker.ts";

describe("turnTracker", () => {
  it("owes an answer to what the person said last until a reply to it is reported in full", () => {
    const turns = createTurnTracker();
    expect(turns.unanswered()).toBeUndefined();
    turns.userSpoke("i1");
    turns.userHeard("i1", "u_i1", true);
    expect(turns.unanswered()).toBe("u_i1");
    turns.replyBegan("r1");
    expect(turns.unanswered()).toBe("u_i1");
    turns.replyDone("r1");
    expect(turns.unanswered()).toBeUndefined();
  });

  it("counts a turn as answered when its words arrive after the reply to it", () => {
    const turns = createTurnTracker();
    turns.userSpoke("i1");
    turns.replyBegan("r1");
    turns.replyDone("r1");
    turns.userHeard("i1", "u_i1", true);
    expect(turns.unanswered()).toBeUndefined();
  });

  it("does not let the reply the person talked over answer what they said then", () => {
    const turns = createTurnTracker();
    turns.userSpoke("i1");
    turns.userHeard("i1", "u_i1", true);
    turns.replyBegan("r1");
    // Barge-in: the second turn begins before the first reply's transcript closes.
    turns.userSpoke("i2");
    turns.replyDone("r1");
    turns.userHeard("i2", "u_i2", true);
    expect(turns.unanswered()).toBe("u_i2");
  });

  it("keeps owing the last words when a later noise had none", () => {
    const turns = createTurnTracker();
    turns.userSpoke("i1");
    turns.userHeard("i1", "u_i1", true);
    turns.userSpoke("i2");
    turns.userDropped("i2");
    expect(turns.unanswered()).toBe("u_i1");
  });

  it("matches words to a turn whose start came without a name", () => {
    const turns = createTurnTracker();
    turns.userSpoke();
    turns.userHeard("i1", "u_i1", false);
    turns.replyBegan();
    turns.replyDone();
    turns.userHeard("i1", "u_i1", true);
    expect(turns.unanswered()).toBeUndefined();
  });

  it("waits for turns in progress to be reported, but not past the time limit", async () => {
    vi.useFakeTimers();
    try {
      const turns = createTurnTracker();
      await turns.heard(1_000);

      turns.userSpoke("i1");
      let heard = false;
      void turns.heard(1_000).then(() => {
        heard = true;
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(heard).toBe(false);
      turns.userHeard("i1", "u_i1", true);
      await vi.advanceTimersByTimeAsync(0);
      expect(heard).toBe(true);

      turns.userSpoke("i2");
      let gaveUp = false;
      void turns.heard(1_000).then(() => {
        gaveUp = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(gaveUp).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(gaveUp).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
