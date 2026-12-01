/**
 * Follows the turns of a live call, so a hang-up can tell whether the bot still
 * owes the person an answer.
 *
 * Vendors report what the person said (its transcription) on their own schedule,
 * often after the bot's reply to it has begun, so the order in which transcripts
 * arrive says nothing. A reply answers the turns the person had begun when the
 * reply began.
 */
export interface TurnTracker {
  /** The person began to speak. `key` names the turn where the vendor names it. */
  userSpoke(key?: string): void;
  /** Words of the person's turn were reported under `turnId`; `done` when no more will come. */
  userHeard(key: string | undefined, turnId: string, done: boolean): void;
  /** The person's turn ended with no words to report (noise, or its transcription failed). */
  userDropped(key?: string): void;
  /** The bot began a reply. `key` names the reply where the vendor names it. */
  replyBegan(key?: string): void;
  /** A reply was reported in full. */
  replyDone(key?: string): void;
  /** Resolves once every turn the person began has been reported in full, or after `timeoutMs`. */
  heard(timeoutMs: number): Promise<void>;
  /** The id the person's last words were reported under, unless a reply to them was reported in full. */
  unanswered(): string | undefined;
}

const UNNAMED = "";

export function createTurnTracker(): TurnTracker {
  /** Turns the person began so far; each gets the next number. */
  let turns = 0;
  /** The latest turn that a reply reported in full came after. */
  let answered = 0;
  let lastHeard: { turn: number; turnId: string } | undefined;
  /** Turns begun whose words are not all reported yet. */
  const open = new Map<string, number>();
  /** Replies in progress, with the latest turn each one answers. */
  const replies = new Map<string, number>();
  let waiting: (() => void)[] = [];

  const settle = () => {
    if (open.size) return;
    for (const resolve of waiting.splice(0)) resolve();
  };

  return {
    userSpoke(key = UNNAMED) {
      if (!open.has(key)) open.set(key, ++turns);
    },
    userHeard(key = UNNAMED, turnId, done) {
      let turn = open.get(key);
      if (turn === undefined) {
        // Its start was announced without this name, or not at all.
        turn = open.get(UNNAMED) ?? ++turns;
        open.delete(UNNAMED);
        open.set(key, turn);
      }
      if (!lastHeard || turn >= lastHeard.turn) lastHeard = { turn, turnId };
      if (done) {
        open.delete(key);
        settle();
      }
    },
    userDropped(key = UNNAMED) {
      if (!open.delete(key)) open.delete(UNNAMED);
      settle();
    },
    replyBegan(key = UNNAMED) {
      replies.set(key, turns);
    },
    replyDone(key = UNNAMED) {
      answered = Math.max(answered, replies.get(key) ?? turns);
      replies.delete(key);
    },
    heard(timeoutMs) {
      if (!open.size) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiting = waiting.filter((entry) => entry !== done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        waiting.push(done);
      });
    },
    unanswered() {
      return lastHeard && lastHeard.turn > answered ? lastHeard.turnId : undefined;
    },
  };
}
