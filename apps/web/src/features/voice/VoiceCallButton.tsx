/**
 * Header / toolbar button to start or manage a live voice call in a chat.
 * Never reveals model or provider details to members.
 */
import { cn } from "../../lib/cn.ts";
import { Icon, IconButton } from "../../ui/index.ts";
import { preloadVoiceTransport } from "./loadTransport.ts";
import type { VoiceCallState } from "./types.ts";

export interface VoiceCallButtonProps {
  callState: VoiceCallState;
  panelOpen: boolean;
  available?: boolean;
  unavailableReason?: string;
  onClick: () => void;
}

export function VoiceCallButton({
  callState,
  panelOpen,
  available,
  unavailableReason,
  onClick,
}: VoiceCallButtonProps) {
  const isLive = callState !== "idle" && callState !== "error";
  const isSpeaking = callState === "speaking";
  const label = isLive ? (panelOpen ? "End voice call" : "Show active voice call") : panelOpen ? "Close voice call panel" : "Start voice call";
  const title = isLive
    ? panelOpen
      ? "End voice call"
      : "Show active voice call"
    : available === false
      ? unavailableReason ?? "Voice calls aren't available"
      : "Start voice call";

  return (
    <span className="relative inline-flex shrink-0">
      <IconButton
        label={label}
        title={title}
        aria-pressed={isLive || panelOpen}
        onClick={onClick}
        // A tap in a direct chat starts the call at once: fetch its transport's code on the way there.
        onPointerEnter={() => preloadVoiceTransport()}
        onPointerDown={() => preloadVoiceTransport()}
        onFocus={() => preloadVoiceTransport()}
        className={cn(
          isLive &&
            (isSpeaking
              ? "!border-accent !bg-sunken !text-accent"
              : "!border-ready !bg-sunken !text-ready"),
          !isLive && available === false && "opacity-60",
        )}
      >
        <Icon.Mic size={18} />
      </IconButton>
      {isLive && (
        <span aria-hidden="true" className="pointer-events-none absolute right-1 top-1 flex size-2">
          <span
            className={cn(
              "absolute inline-flex size-full rounded-full opacity-60 motion-safe:animate-ping",
              isSpeaking ? "bg-accent" : "bg-ready",
            )}
          />
          <span
            className={cn(
              "relative inline-flex size-2 rounded-full",
              isSpeaking ? "bg-accent" : "bg-ready",
            )}
          />
        </span>
      )}
    </span>
  );
}
