import { useEffect, useMemo, useRef, useState } from "react";
import type { Bot } from "@botyard/core";
import { resolveAuthor, type ChatMessage } from "./types.ts";

function turnId(message: ChatMessage) {
  const row = message.parts.find((p) => p.type === "data-botyard-stream-row");
  return row && "data" in row && typeof row.data === "string" ? row.data.replace(/:\d+$/, "") : message.id;
}

function outcome(message: ChatMessage, finished: boolean) {
  if (message.parts.some((p) => "state" in p && p.state === "approval-requested")) return "needs your approval";
  if (!finished || message.metadata?.incomplete || message.parts.some((p) => "state" in p && p.state === "approval-responded")) return;
  return "replied";
}

/** Stored turns include replies from other tabs and bots, and continuations under an existing message ID. */
export function TurnAnnouncements({ history, live, finished, bots, fallbackBotId }: {
  history: ChatMessage[];
  live?: ChatMessage;
  finished: boolean;
  bots: ReadonlyMap<string, Bot>;
  fallbackBotId?: string;
}) {
  const stored = useMemo(() => {
    const turns = new Map<string, { message: ChatMessage; index: number }>();
    for (const [index, message] of history.entries()) {
      if (message.role === "assistant") turns.set(turnId(message), { message, index });
    }
    return turns;
  }, [history]);
  const previous = useRef<typeof stored | undefined>(undefined);
  const oldest = useRef<string | undefined>(undefined);
  const reported = useRef(new Map<string, ReturnType<typeof outcome>>());
  const [notice, setNotice] = useState({ count: 0, text: "" });
  const liveId = live?.role === "assistant" ? live.id : undefined;
  const liveOutcome = live?.role === "assistant" ? outcome(live, finished) : undefined;
  const liveAuthor = live ? resolveAuthor(live, bots, fallbackBotId) : undefined;
  const liveName = liveAuthor?.type === "bot" ? liveAuthor.bot?.name : undefined;

  useEffect(() => {
    const notices: string[] = [];
    function record(id: string, phase: ReturnType<typeof outcome>, name: string | undefined, announce: boolean) {
      if (reported.current.get(id) === phase) return;
      reported.current.set(id, phase);
      if (announce && phase) notices.push(`${name ?? "A bot"} ${phase}`);
    }
    if (previous.current !== stored) {
      // On first load and when paging backward, seed existing turns silently.
      const firstExisting = oldest.current ? history.findIndex((m) => m.id === oldest.current) : 0;
      for (const [id, { message, index }] of stored) {
        if (previous.current?.get(id)?.message === message) continue;
        const appended = previous.current !== undefined && index >= firstExisting;
        const author = resolveAuthor(message, bots, fallbackBotId);
        record(id, outcome(message, true), author.type === "bot" ? author.bot?.name : undefined, appended);
      }
      oldest.current = history[0]?.id;
      previous.current = stored;
    }
    if (liveId && liveOutcome && !stored.has(liveId)) record(liveId, liveOutcome, liveName, true);
    if (notices.length) setNotice((n) => ({ count: n.count + 1, text: notices.join(". ") }));
  }, [history, stored, liveId, liveOutcome, liveName, bots, fallbackBotId]);

  return <div className="sr-only" aria-live="polite" aria-atomic="true"><span key={notice.count}>{notice.text}</span></div>;
}
