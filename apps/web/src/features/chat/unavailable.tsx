/**
 * A stored message whose content the server could not read (PROTOCOL.md: `data-botyard-unavailable`).
 * The server lists it with only that part, so the rest of its page still shows. `missing` and
 * `damaged` will not come back; `failed` was a read error, so the page it is on can be asked for again.
 */
import { createContext, useContext, useRef, useState } from "react";
import { Button, Icon, Spinner } from "../../ui/index.ts";
import { FocusHandoffContext, messageRow } from "./focusHandoff.ts";
import type { ChatPart } from "./types.ts";

export const UNAVAILABLE_PART = "data-botyard-unavailable";

export type UnavailableReason = "missing" | "damaged" | "failed";

export function unavailableReason(part: ChatPart): UnavailableReason | null {
  if (part.type !== UNAVAILABLE_PART) return null;
  const reason = (part as { data?: { reason?: unknown } }).data?.reason;
  // An unknown reason from a newer server is not claimed to be temporary.
  return reason === "failed" || reason === "damaged" ? reason : "missing";
}

/** Fetches again the history page holding this message. */
export const RetryMessageContext = createContext<((messageId: string) => Promise<void>) | undefined>(undefined);

const SENTENCES: Record<UnavailableReason, string> = {
  missing: "This message's content is no longer stored, so it can't be shown.",
  damaged: "This message's stored content is damaged, so it can't be shown.",
  failed: "This message's content couldn't be loaded just now.",
};

export function UnavailableContent({ messageId, reason }: { messageId: string; reason: UnavailableReason }) {
  const retry = useContext(RetryMessageContext);
  const hand = useContext(FocusHandoffContext);
  const button = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const busy = state === "loading";
  const tryAgain = () => {
    const from = button.current;
    if (busy || !retry || !from) return;
    // Once the content loads this button goes away: focus then moves to the message itself.
    const active = document.activeElement;
    if (hand && (active === from || !active || active === document.body)) hand(from, () => messageRow(messageId));
    setState("loading");
    retry(messageId).then(() => setState("idle"), () => setState("error"));
  };
  return (
    <div role="note" className="flex flex-wrap items-center gap-2 rounded-control border border-dashed border-line px-3 py-2 text-[13px] text-subtle">
      <Icon.Info size={15} className="shrink-0" />
      <span>{SENTENCES[reason]}</span>
      {reason === "failed" && retry && (
        // Not `disabled` while loading: a disabled button loses keyboard focus.
        <Button ref={button} size="sm" aria-disabled={busy || undefined} aria-busy={busy || undefined} icon={busy ? <Spinner /> : undefined} onClick={tryAgain}>
          Try again
        </Button>
      )}
      {state === "error" && <span role="alert">Still couldn't load it. Try again in a moment.</span>}
    </div>
  );
}
