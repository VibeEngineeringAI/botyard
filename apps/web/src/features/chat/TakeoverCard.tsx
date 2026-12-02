import { createContext, useContext } from "react";
import { Button, Icon, Pill } from "../../ui/index.ts";
import { extractOriginHost, stripBidi, stripBidiOptional } from "../browser/originDisplay.ts";
import { str, type ToolView } from "./tools.ts";

export interface TakeoverActionContextValue {
  canTakeControl: boolean;
  openBrowserTakeover: (binding: { expectedOrigin?: string; expectedTargetId?: string; botId?: string }) => void;
  openBrowserScreen?: (botId?: string) => void;
}

export const TakeoverActionContext = createContext<TakeoverActionContextValue>({
  canTakeControl: false,
  openBrowserTakeover: () => {},
});

const REASON_LABELS: Record<string, string> = {
  login: "Sign-in needed",
  mfa: "Multi-factor verification",
  captcha: "CAPTCHA check",
  payment: "Payment step",
  confirm: "Confirmation needed",
  other: "Human takeover needed",
};

/**
 * Renders `request_human_takeover` calls in the chat thread.
 * Shows the authoritative browser-reported origin/URL (never trusting bot-supplied URL text),
 * warns never to enter passwords in chat, discloses that handback screenshots go to the model
 * provider, and opens/focuses the docked ScreenView with origin/target consent binding.
 */
export function TakeoverCard({ view, botName, botId }: { view: ToolView; botName?: string; botId?: string }) {
  const { canTakeControl, openBrowserTakeover } = useContext(TakeoverActionContext);
  const out = (view.output && typeof view.output === "object" ? view.output : {}) as Record<string, unknown>;
  const reason = str(out.reason) ?? str(view.input.reason) ?? "other";
  const message = stripBidi(str(out.message) ?? str(view.input.message) ?? "Please take over the live browser to continue.");
  // Strictly use authoritative browser-reported origin/url/targetId from tool output, never bot input.
  const rawOrigin = str(out.origin);
  const origin = stripBidiOptional(rawOrigin);
  const url = stripBidiOptional(str(out.url));
  const targetId = str(out.targetId);
  const status = str(out.status);
  const host = extractOriginHost(origin, url);
  const isUntrustedOrigin = !origin || origin === "data:" || origin === "null" || origin === "about:blank";

  return (
    <section
      aria-label={`Browser takeover request: ${REASON_LABELS[reason] ?? "Human takeover needed"}`}
      className="flex flex-col gap-2.5 rounded-panel border border-line bg-surface p-3.5 text-[13px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon.Shield size={16} className="shrink-0 text-accent" />
          <strong className="font-semibold text-ink">{REASON_LABELS[reason] ?? "Human takeover needed"}</strong>
        </div>
        <Pill tone={status === "no_one_present" ? "neutral" : "accent"} className="text-[11px]">
          {status === "no_one_present" ? "Unattended run" : "Live browser"}
        </Pill>
      </div>

      <p className="m-0 break-words text-ink">
        <bdi>{message}</bdi>
      </p>

      <div className="rounded-control border border-line bg-sunken px-2.5 py-2 text-[12px]">
        <div className="text-subtle">Browser-reported origin (authoritative):</div>
        {host && (
          <div dir="ltr" className="break-all font-mono text-[13px] font-semibold text-ink">
            <bdi dir="ltr">{host}</bdi>
          </div>
        )}
        <div dir="ltr" className="break-all font-mono text-ink" title={url ?? origin}>
          <bdi dir="ltr">{origin ?? "No active page"}</bdi>
        </div>
        {url && url !== origin && (
          <div dir="ltr" className="break-all font-mono text-[11.5px] text-subtle" title={url}>
            <bdi dir="ltr">{url}</bdi>
          </div>
        )}
      </div>

      {isUntrustedOrigin && status !== "no_one_present" && (
        <p className="m-0 text-[12px] text-danger">
          Cannot verify a real web origin (<bdi dir="ltr" className="break-all font-mono">{origin ?? "none"}</bdi>). Do not enter credentials on non-web or blank pages.
        </p>
      )}

      <p className="m-0 text-[12px] text-subtle">
        Botyard never asks for passwords in chat. Enter credentials only in the live browser panel. When you hand control back, a redacted screenshot and page summary are sent to {botName ? `${botName}'s` : "the bot's"} model provider.
      </p>

      {status !== "no_one_present" && canTakeControl && !isUntrustedOrigin && (
        <div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => openBrowserTakeover({ expectedOrigin: rawOrigin, expectedTargetId: targetId, ...(botId ? { botId } : {}) })}
          >
            Take control
          </Button>
        </div>
      )}
    </section>
  );
}
