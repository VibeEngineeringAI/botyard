/**
 * Dockable live voice call panel rendered directly above the chat composer.
 *
 * Grok-inspired presence:
 * - Bot-color-anchored 44px living waveform visualizer subscribed directly to
 *   the audio level store (zero React re-renders of the surrounding thread).
 * - Distinct motion, border tint, and status copy for Connecting, Listening,
 *   Muted, Thinking, Running tool (with friendly label), and Speaking.
 * - Stable control slots on desktop and ≥44px thumb-friendly controls on mobile.
 * - 1-tap horizontal avatar bot chips in group chats (always visible pre-call
 *   even when one bot is unavailable).
 * - Never exposes provider or model names to non-admin members.
 */
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Bot } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { BotAvatar, Button, Icon, IconButton, Input, Pill, Select, Spinner } from "../../ui/index.ts";
import { preloadVoiceTransport } from "./loadTransport.ts";
import type { VoiceCallState } from "./types.ts";
import type { UseVoiceCallResult } from "./useVoiceCall.ts";

export interface VoiceCallPanelProps {
  /** Active bots eligible for voice calls in this conversation (1 in direct chats, 1+ in groups). */
  bots: readonly Bot[];
  /** Currently selected bot id (defaults to bots[0]). */
  selectedBotId: string;
  onSelectBotId: (botId: string) => void;
  voice: UseVoiceCallResult;
  /** Whether the viewer is an admin (allows linking to provider settings when unavailable). */
  isAdmin?: boolean;
  onClose: () => void;
}

const BAR_WEIGHTS = [0.38, 0.72, 1, 0.86, 0.96, 0.68, 0.42] as const;

const TOOL_LABELS: Record<string, string> = {
  post_to_chat: "Posting to chat…",
  computer_exec: "Running command…",
  computer_read: "Reading file…",
  computer_read_file: "Reading file…",
  computer_write: "Writing file…",
  computer_write_file: "Writing file…",
  library_list: "Checking Library…",
  memory_list: "Checking memory…",
  memory_search: "Checking memory…",
  memory_save: "Saving note…",
  memory_write: "Saving note…",
  memory_delete: "Updating memory…",
  web_search: "Searching web…",
  web_fetch: "Reading page…",
  bot_message: "Asking teammate…",
};

function formatToolLabel(toolName: string): string {
  const known = TOOL_LABELS[toolName];
  if (known) return known;
  const readable = toolName
    .replace(/^[a-z0-9-]+__/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return readable ? `Using ${readable}…` : "Running tool…";
}

function statusDisplay(
  callState: VoiceCallState,
  activeTool: string | null,
  muted: boolean,
): { label: string; tone: "neutral" | "accent" | "ready" | "busy" | "danger" | "idle"; dot?: boolean } {
  switch (callState) {
    case "connecting":
      return { label: "Connecting…", tone: "busy", dot: true };
    case "listening":
      return muted ? { label: "Muted", tone: "neutral" } : { label: "Listening", tone: "ready", dot: true };
    case "thinking":
      return { label: activeTool ? formatToolLabel(activeTool) : "Thinking…", tone: "busy", dot: true };
    case "speaking":
      return { label: "Speaking", tone: "accent", dot: true };
    case "error":
      return { label: "Error", tone: "danger" };
    case "idle":
      return { label: "Ready", tone: "idle" };
  }
}

function panelBorderClass(callState: VoiceCallState, muted: boolean): string {
  if (callState === "speaking") return "border-accent/55";
  if (callState === "listening") return muted ? "border-line" : "border-ready/50";
  if (callState === "connecting" || callState === "thinking") return "border-busy/50";
  if (callState === "error") return "border-danger/60";
  return "border-line";
}

export function VoiceCallPanel({
  bots,
  selectedBotId,
  onSelectBotId,
  voice,
  isAdmin = false,
  onClose,
}: VoiceCallPanelProps) {
  const [simText, setSimText] = useState("");
  const captionRef = useRef<HTMLDivElement | null>(null);
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const activeBot = bots.find((b) => b.id === (voice.session?.botId ?? selectedBotId)) ?? bots[0];
  const isLive = voice.active;
  const isUnavailable = voice.status !== undefined && !voice.status.available;
  const badge = statusDisplay(voice.callState, voice.activeTool, voice.muted);
  const voicePresets = voice.status?.voices ?? [];
  const effectiveVoice = voice.selectedVoice || voice.status?.voice || "";

  // An open panel means a call is near: fetch the code of the transport the status names.
  const transportKind = voice.status?.available ? voice.status.transport : undefined;
  useEffect(() => {
    if (transportKind) preloadVoiceTransport(transportKind);
  }, [transportKind]);

  // Auto-scroll live captions to the newest words as the bot speaks.
  useEffect(() => {
    const el = captionRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [voice.liveCaption?.text]);

  const handleSimulateSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = simText.trim();
    if (!trimmed) return;
    voice.simulateSpeech(trimmed);
    setSimText("");
  };

  const handleEndCall = () => {
    void voice.endCall();
    onClose();
  };

  const handleStartCall = (targetId?: string) => {
    const id = targetId ?? activeBot?.id;
    if (!id) return;
    void voice.startCall({ botId: id, voice: voice.selectedVoice || undefined });
  };

  return (
    <section
      aria-label="Live voice call"
      className={cn(
        "mb-2 flex flex-col gap-2.5 rounded-panel border bg-surface px-3.5 py-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-colors duration-200 max-shell:mx-2.5",
        panelBorderClass(voice.callState, voice.muted),
      )}
    >
      {/* Header row: bot presence + status + desktop controls */}
      <div className="flex items-center gap-3">
        {isLive ? (
          <VoicePresenceOrb
            bot={activeBot}
            callState={voice.callState}
            muted={voice.muted}
            activeTool={voice.activeTool}
            subscribeAudioLevel={voice.subscribeAudioLevel}
          />
        ) : (
          activeBot && <BotBuddy name={activeBot.name} color={activeBot.color} glyph={activeBot.glyph} size={34} />
        )}

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <strong className="truncate text-[14px] font-semibold text-ink">
              {activeBot?.name ?? "Voice call"}
            </strong>
            <span role="status" className="inline-flex items-center gap-1.5">
              <Pill tone={badge.tone} dot={badge.dot}>
                {badge.label}
              </Pill>
            </span>
          </div>
          {isLive && (
            <VoiceWaveform
              state={voice.callState}
              muted={voice.muted}
              activeTool={voice.activeTool}
              botColor={activeBot?.color}
              subscribeAudioLevel={voice.subscribeAudioLevel}
            />
          )}
          {!isLive && activeBot?.role && (
            <span className="truncate text-[12px] text-subtle">{activeBot.role}</span>
          )}
        </div>

        {/* Desktop live controls; on mobile keep an immediate top-right End/Close button alongside the bottom thumb row */}
        {isLive ? (
          roomy ? (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={voice.callState !== "speaking"}
                onClick={voice.interrupt}
                title="Stop the bot mid-sentence"
              >
                Interrupt
              </Button>
              <IconButton
                size="sm"
                variant={voice.muted ? "danger" : "secondary"}
                label={voice.muted ? "Unmute microphone" : "Mute microphone"}
                title={voice.muted ? "Unmute microphone" : "Mute microphone"}
                aria-pressed={voice.muted}
                onClick={voice.toggleMute}
              >
                {voice.muted ? <Icon.MicOff size={16} /> : <Icon.Mic size={16} />}
              </IconButton>
              <Button
                size="sm"
                variant="danger"
                icon={<Icon.PhoneOff size={14} />}
                onClick={handleEndCall}
                className="!border-danger !bg-danger !text-white hover:opacity-90"
              >
                End call
              </Button>
            </div>
          ) : (
            <IconButton
              size="sm"
              label="End and close voice call"
              title="End voice call"
              onClick={handleEndCall}
              className="shrink-0"
            >
              <Icon.Close size={16} />
            </IconButton>
          )
        ) : (
          <div className="flex shrink-0 items-center gap-1.5">
            {!isUnavailable && !voice.statusError && activeBot && (
              <Button
                size="sm"
                variant="primary"
                icon={<Icon.Mic size={14} />}
                loading={voice.statusLoading}
                onClick={() => handleStartCall()}
              >
                Start call
              </Button>
            )}
            <IconButton
              size="sm"
              label="Close voice panel"
              onClick={() => {
                voice.clearError();
                onClose();
              }}
            >
              <Icon.Close size={15} />
            </IconButton>
          </div>
        )}
      </div>

      {/* Group bot picker chips (always shown pre-call in multi-bot chats, even if one bot is unavailable) */}
      {!isLive && bots.length > 1 && (
        <div
          role="radiogroup"
          aria-label="Bot for voice call"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          {bots.map((b) => {
            const selected = b.id === activeBot?.id;
            return (
              <button
                key={b.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onSelectBotId(b.id)}
                className={cn(
                  "inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-2 rounded-full border px-2.5 py-1 text-[13px] font-medium transition-colors max-shell:min-h-11",
                  selected
                    ? "border-accent bg-sunken text-ink"
                    : "border-line bg-surface text-subtle hover:bg-sunken hover:text-ink",
                )}
              >
                <BotAvatar color={b.color} glyph={b.glyph} size="xs" />
                <span className="max-w-[140px] truncate">{b.name}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Voice preset picker */}
      {!isLive && !isUnavailable && voicePresets.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[12px] text-subtle">
            <span>Voice</span>
            <Select
              aria-label="Voice preset"
              value={effectiveVoice}
              onChange={(e) => voice.setSelectedVoice(e.target.value)}
              className="max-shell:[&_select]:text-[16px]"
            >
              {voicePresets.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
            </Select>
          </label>
        </div>
      )}

      {/* Status check error */}
      {voice.statusError != null && !isLive && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control border border-danger/60 px-3 py-2 text-[13px]">
          <Icon.Alert size={15} className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1">{errorMessage(voice.statusError)}</span>
          <Button size="sm" variant="secondary" onClick={voice.retryStatus}>
            Retry
          </Button>
        </div>
      )}

      {/* Unavailable notice (with setup link for admins) */}
      {isUnavailable && !isLive && (
        <div role="status" className="flex flex-wrap items-start gap-2 rounded-control bg-sunken px-3 py-2 text-[13px] text-subtle">
          <Icon.Info size={15} className="mt-0.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1">{voice.status?.reason ?? "Voice calls aren't available right now."}</span>
          {isAdmin && (
            <Link
              to="/models/providers"
              className="shrink-0 text-[13px] font-medium text-accent hover:underline"
            >
              Configure providers
            </Link>
          )}
        </div>
      )}

      {/* Call / transport error */}
      {voice.error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control border border-danger px-3 py-2 text-[13px]">
          <Icon.Alert size={15} className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1">{voice.error}</span>
          {isLive ? (
            <Button size="sm" variant="secondary" onClick={voice.clearError}>
              Dismiss
            </Button>
          ) : (
            !isUnavailable &&
            activeBot && (
              <Button size="sm" variant="secondary" onClick={() => handleStartCall()}>
                Try again
              </Button>
            )
          )}
        </div>
      )}

      {/* Non-blocking transcript persistence warning */}
      {voice.transcriptWarning && (
        <div role="status" className="flex items-center gap-2 rounded-control bg-sunken px-3 py-1.5 text-[12px] text-subtle">
          <Icon.Alert size={13} className="shrink-0 text-busy" />
          <span>{voice.transcriptWarning}</span>
        </div>
      )}

      {/* Live caption strip (full-width text, auto-scrolled to latest words) */}
      {voice.liveCaption && (
        <div
          ref={captionRef}
          aria-live={voice.liveCaption.final ? "polite" : "off"}
          className="flex max-h-24 flex-col gap-0.5 overflow-y-auto rounded-control bg-sunken px-3 py-2 text-[13px]"
        >
          <span className="text-[11px] font-semibold uppercase tracking-wide text-subtle">
            {voice.liveCaption.role === "user" ? "You" : activeBot?.name ?? "Bot"}
          </span>
          <p
            className={cn(
              "m-0 break-words leading-snug",
              voice.liveCaption.final ? "text-subtle" : "text-ink",
            )}
          >
            {voice.liveCaption.text}
          </p>
        </div>
      )}

      {/* Demo mode "Simulate speaking" form */}
      {isLive && voice.protocol === "mock" && (
        <form onSubmit={handleSimulateSubmit} className="flex items-center gap-2">
          <Input
            aria-label="Simulate speaking"
            placeholder="Simulate speaking in demo mode…"
            value={simText}
            onChange={(e) => setSimText(e.target.value)}
            className="h-9 text-[13px] max-shell:h-11 max-shell:text-[16px]"
          />
          <Button type="submit" size="sm" variant="secondary" disabled={!simText.trim()}>
            Speak
          </Button>
        </form>
      )}

      {/* Mobile thumb-friendly bottom control row (≥44px touch targets) */}
      {isLive && !roomy && (
        <div className="grid grid-cols-3 gap-2 pt-0.5">
          <Button
            size="md"
            variant={voice.muted ? "danger" : "secondary"}
            icon={voice.muted ? <Icon.MicOff size={16} /> : <Icon.Mic size={16} />}
            aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={voice.muted}
            onClick={voice.toggleMute}
            className="h-11 justify-center"
          >
            {voice.muted ? "Unmute" : "Mute"}
          </Button>
          <Button
            size="md"
            variant="secondary"
            disabled={voice.callState !== "speaking"}
            onClick={voice.interrupt}
            className="h-11 justify-center"
          >
            Interrupt
          </Button>
          <Button
            size="md"
            variant="danger"
            aria-label="End call"
            icon={<Icon.PhoneOff size={15} />}
            onClick={handleEndCall}
            className="h-11 justify-center !border-danger !bg-danger !text-white hover:opacity-90"
          >
            End call
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * 44px bot-color-anchored presence halo that breathes with the live audio level
 * directly via DOM style updates (zero React re-renders during calls).
 */
function VoicePresenceOrb({
  bot,
  callState,
  muted,
  activeTool,
  subscribeAudioLevel,
}: {
  bot: Bot | undefined;
  callState: VoiceCallState;
  muted: boolean;
  activeTool: string | null;
  subscribeAudioLevel: (listener: (level: number) => void) => () => void;
}) {
  const faceRef = useRef<HTMLSpanElement | null>(null);
  const ringRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const el = ringRef.current;
    if (!el) return;
    faceRef.current?.style.removeProperty("--buddy-speech");
    if (muted && callState === "listening") {
      el.style.transform = "scale(1)";
      el.style.opacity = "0.12";
      return;
    }
    return subscribeAudioLevel((level) => {
      const target = ringRef.current;
      if (!target) return;
      const scale = 1 + Math.min(0.28, level * 0.32);
      const opacity = 0.16 + Math.min(0.45, level * 0.5);
      target.style.transform = `scale(${scale.toFixed(3)})`;
      target.style.opacity = opacity.toFixed(3);
      if (callState === "speaking") {
        faceRef.current?.style.setProperty("--buddy-speech", (0.45 + Math.min(1.25, level * 2)).toFixed(3));
      }
    });
  }, [callState, muted, subscribeAudioLevel]);

  const ringColor =
    callState === "speaking"
      ? (bot?.color ?? "var(--color-accent)")
      : callState === "listening"
        ? "var(--color-ready)"
        : "var(--color-busy)";

  return (
    <span className="relative inline-flex size-11 shrink-0 items-center justify-center">
      <span
        ref={ringRef}
        aria-hidden="true"
        style={{ backgroundColor: ringColor }}
        className={cn(
          "pointer-events-none absolute inset-0 rounded-full opacity-20 transition-[transform,opacity] duration-75 motion-reduce:transition-none",
          (callState === "connecting" || callState === "thinking") && "motion-safe:animate-pulse",
        )}
      />
      <span ref={faceRef} className="relative z-10 inline-flex items-center justify-center">
        {bot ? (
          <BotBuddy
            name={bot.name}
            color={bot.color}
            glyph={bot.glyph}
            size={36}
            mood={callState === "speaking" ? "speaking" : callState === "thinking" ? "working"
              : callState === "listening" && !muted ? "listening" : "idle"}
          />
        ) : (
          <span className="inline-flex size-9 items-center justify-center rounded-full bg-sunken text-ink">
            <Icon.Mic size={18} />
          </span>
        )}
      </span>
      {callState === "thinking" && activeTool && (
        <span
          aria-hidden="true"
          className="absolute -bottom-0.5 -right-0.5 z-20 inline-flex size-4 items-center justify-center rounded-full bg-surface ring-1 ring-line"
        >
          <Spinner size={10} className="text-busy" />
        </span>
      )}
    </span>
  );
}

/**
 * 7-bar responsive waveform subscribed directly to the audio level store so
 * 60ms level updates mutate only bar scaleY transforms without re-rendering React.
 */
function VoiceWaveform({
  state,
  muted,
  activeTool,
  botColor,
  subscribeAudioLevel,
}: {
  state: VoiceCallState;
  muted: boolean;
  activeTool: string | null;
  botColor?: string;
  subscribeAudioLevel: (listener: (level: number) => void) => () => void;
}) {
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    let realSignalAt = 0;
    const applyLevel = (raw: number) => {
      const effective = muted && state === "listening" ? 0 : raw;
      if (effective > 0.03) realSignalAt = Date.now();
      for (let i = 0; i < BAR_WEIGHTS.length; i++) {
        const bar = barRefs.current[i];
        if (!bar) continue;
        const scale = Math.max(0.18, Math.min(1, 0.18 + effective * 0.82 * BAR_WEIGHTS[i]!));
        bar.style.transform = `scaleY(${scale.toFixed(3)})`;
        bar.style.opacity = effective < 0.02 ? "0.35" : "1";
      }
    };

    if (muted && state === "listening") {
      applyLevel(0);
      return;
    }
    const unsub = subscribeAudioLevel(applyLevel);

    // WebKit/iOS Safari often reports zeros from AnalyserNode on remote WebRTC
    // MediaStreams; gently animate the speaking bars when no live RMS arrives.
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let phase = 0;
    const fallbackTimer =
      state === "speaking" && !reduced
        ? setInterval(() => {
            if (Date.now() - realSignalAt < 400) return;
            phase += 0.55;
            for (let i = 0; i < BAR_WEIGHTS.length; i++) {
              const bar = barRefs.current[i];
              if (!bar) continue;
              const wave = 0.45 + 0.45 * Math.sin(phase + i * 0.9);
              const scale = Math.max(0.22, Math.min(1, 0.2 + wave * 0.75 * BAR_WEIGHTS[i]!));
              bar.style.transform = `scaleY(${scale.toFixed(3)})`;
              bar.style.opacity = "1";
            }
          }, 110)
        : null;

    return () => {
      unsub();
      if (fallbackTimer) clearInterval(fallbackTimer);
    };
  }, [muted, state, subscribeAudioLevel]);

  const useBotColor = state === "speaking" && Boolean(botColor);
  const barTone =
    state === "speaking"
      ? "bg-accent"
      : state === "listening"
        ? muted
          ? "bg-subtle"
          : "bg-ready"
        : "bg-busy";

  return (
    <span
      aria-hidden="true"
      data-testid="voice-audio-meter"
      className="inline-flex h-4 items-center gap-[3px]"
    >
      {BAR_WEIGHTS.map((_, i) => (
        <span
          key={i}
          ref={(el) => {
            barRefs.current[i] = el;
          }}
          style={useBotColor ? { backgroundColor: botColor, transform: "scaleY(0.2)" } : { transform: "scaleY(0.2)" }}
          className={cn(
            "h-full w-[3px] origin-center rounded-full transition-transform duration-75 motion-reduce:transition-none",
            !useBotColor && barTone,
            (state === "connecting" || (state === "thinking" && !activeTool)) && "motion-safe:animate-pulse",
          )}
        />
      ))}
    </span>
  );
}
