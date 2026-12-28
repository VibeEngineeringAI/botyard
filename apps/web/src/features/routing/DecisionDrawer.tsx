import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Bot, ComplexityTier, ModelProfile, RoutingDecision } from "@botyard/core";
import { COMPLEXITY_ORDER } from "@botyard/core/rules";
import { api, errorMessage } from "../../lib/api.ts";
import { Button, DefinitionList, Drawer, Icon, Mono, Pill, SectionLabel, useToast } from "../../ui/index.ts";
import { usePolicies } from "../models/hooks.ts";
import { COMPLEXITY_LABEL, METHOD_TEXT, TASK_INFO, reasonText, signalFacts, tokens } from "../models/logic.ts";
import { nameLists } from "../usage/names.ts";
import { attemptErrorLabel, botLabel, useCallCost } from "./cost.ts";
import { choiceLabel } from "../models/PreviewPanel.tsx";
import { ScoreTrack } from "../models/ScoreTrack.tsx";
import { formatDateTime } from "../../lib/time.ts";

const DEFAULT_THRESHOLDS = { standard: 0.35, complex: 0.7 };

/** Why one model call went where it did. Metadata only: the conversation itself is never shown. */
export function DecisionDrawer({ decision: d, bot, profiles, onClose }: { decision: RoutingDecision; bot?: Bot; profiles: ReadonlyMap<string, ModelProfile>; onClose: () => void }) {
  const policies = usePolicies();
  const policy = policies.data?.items.find((p) => p.id === d.policyId);
  const a = d.assessment;
  const thresholds = policy?.complexity.thresholds ?? DEFAULT_THRESHOLDS;
  const cost = useCallCost()(d);
  // The same cached list the pages read, with the abort signal: whether it loaded decides between "deleted" and "unknown".
  const bots = useQuery(nameLists.bots);
  const botName = bot?.name ?? botLabel(d.botId, bots);

  return (
    <Drawer open onClose={onClose} title="Routing decision" className="shell:w-[min(440px,100vw)]">
      <div className="flex flex-col gap-5 p-4">
        <p className="m-0 flex items-start gap-2 rounded-control bg-sunken px-3 py-2.5 text-[12.5px]">
          <Icon.Shield size={16} className="mt-px shrink-0 text-subtle" />
          <span>Message text is not available here by design. The routing log keeps only facts about the turn: scores, signals, models and tokens.</span>
        </p>

        <DefinitionList
          items={[
            ["When", formatDateTime(d.at, { weekday: true, year: true, seconds: true, zone: true })],
            ["Bot", botName],
            ["Task", TASK_INFO[d.task]?.label ?? d.task],
            [
              "Policy",
              d.policyId ? (
                <Link key="p" to="/models/policies/$policyId" params={{ policyId: d.policyId }}>
                  {policy?.name ?? "Deleted policy"}
                </Link>
              ) : (
                "None: the bot's pinned model"
              ),
            ],
            ["Answered by", choiceLabel(d.chosen, profiles)],
          ]}
        />

        {a ? (
          <section aria-label="Complexity" className="flex flex-col gap-3">
            <SectionLabel as="h3">Complexity</SectionLabel>
            <div className="pt-4">
              <ScoreTrack score={a.score} thresholds={thresholds} />
            </div>
            <TierExplanation decision={d} stepDownAfter={policy?.complexity.stepDownAfter} />
            {a.reasons.length > 0 && (
              <ul aria-label="Reasons" className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
                {a.reasons.map((r) => (
                  <li key={r} className="flex items-start gap-2">
                    <Icon.ChevronRight size={14} className="mt-0.5 shrink-0 text-subtle" />
                    {reasonText(r)}
                  </li>
                ))}
              </ul>
            )}
            <SectionLabel as="h3" className="mt-1">
              Signals
            </SectionLabel>
            <DefinitionList items={signalFacts(a.signals)} />
          </section>
        ) : (
          <p className="m-0 text-[13px] text-subtle">This call was not scored for complexity (for example a title or a summary).</p>
        )}

        <section aria-label="Attempts" className="flex flex-col gap-2">
          <SectionLabel as="h3">Models tried, in order</SectionLabel>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {d.attempts.map((t, i) => (
              <li key={i} className="flex items-start gap-2.5 text-[13px]">
                <span className="w-4 shrink-0 pt-0.5 text-right font-mono text-[12px] text-subtle">{i + 1}</span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">{choiceLabel(t, profiles)}</span>
                  <Mono className="truncate text-[12px] text-subtle">{t.model}</Mono>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-0.5">
                  {t.ok ? (
                    <Pill tone="ready" dot>
                      Answered
                    </Pill>
                  ) : (
                    <Pill tone="danger" dot>
                      {t.error ? attemptErrorLabel(t.error, "pill") : "Failed"}
                    </Pill>
                  )}
                  {t.ms !== undefined && <span className="font-mono text-[11.5px] text-subtle">{(t.ms / 1000).toFixed(1)}s</span>}
                </span>
              </li>
            ))}
          </ol>
        </section>

        <section aria-label="Context and usage" className="flex flex-col gap-2">
          <SectionLabel as="h3">Context and usage</SectionLabel>
          <DefinitionList
            items={[
              ["Context sent", d.contextTokens !== undefined ? `${tokens(d.contextTokens)} tokens` : "—"],
              ["Older messages", d.usedCheckpointId ? "A checkpoint summary stood in for them" : "Sent as they are"],
              ["Tokens in / out", d.inputTokens !== undefined || d.outputTokens !== undefined ? `${(d.inputTokens ?? 0).toLocaleString()} / ${(d.outputTokens ?? 0).toLocaleString()}` : "—"],
              ["Cost", cost.startsWith("≈") ? `${cost} (estimated from a price list)` : cost === "No cost recorded" ? "No cost recorded with this call. It is not priced afterwards at a later price." : cost],
            ]}
          />
        </section>

        <PinTier conversationId={d.conversationId} pinnedAtTheTime={a?.method === "pinned" ? a.tier : undefined} />
      </div>
    </Drawer>
  );
}

function TierExplanation({ decision: d, stepDownAfter }: { decision: RoutingDecision; stepDownAfter?: number }) {
  const a = d.assessment!;
  const lines: string[] = [];
  if (a.method === "pinned") lines.push(`Pinned to ${COMPLEXITY_LABEL[a.tier]} by an admin, so the score did not decide.`);
  else if (a.method === "disabled") lines.push("Complexity routing is off in this policy, so the turn was treated as standard.");
  else if (a.rawTier !== a.tier) {
    if (a.reasons.includes("held-by-step-down-rule"))
      lines.push(
        `The score alone gives ${COMPLEXITY_LABEL[a.rawTier]}, but it was held at ${COMPLEXITY_LABEL[a.tier]} by the step-down rule${stepDownAfter ? `: it needs ${stepDownAfter} easier turns in a row` : ""}.`,
      );
    else lines.push(`The score alone gives ${COMPLEXITY_LABEL[a.rawTier]}; ${COMPLEXITY_LABEL[a.tier]} was used.`);
  }
  if (a.previousTier && a.previousTier !== a.tier) {
    const up = COMPLEXITY_ORDER.indexOf(a.tier) > COMPLEXITY_ORDER.indexOf(a.previousTier);
    lines.push(`${up ? "Stepped up" : "Stepped down"} from ${COMPLEXITY_LABEL[a.previousTier]} on the turn before.`);
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-subtle">Score alone</span>
        <Pill>{COMPLEXITY_LABEL[a.rawTier]}</Pill>
        <Icon.ChevronRight size={14} className="text-subtle" />
        <span className="text-subtle">Used</span>
        <Pill tone="accent">{COMPLEXITY_LABEL[a.tier]}</Pill>
        <span className="ml-auto text-[12px] text-subtle">{METHOD_TEXT[a.method] ?? a.method}</span>
      </div>
      {lines.map((l) => (
        <p key={l} className="m-0 text-[13px]">
          {l}
        </p>
      ))}
    </div>
  );
}

/** Pin the decision's conversation to a tier, or clear the pin. The conversation itself is never loaded. */
function PinTier({ conversationId, pinnedAtTheTime }: { conversationId: string; pinnedAtTheTime?: ComplexityTier }) {
  const toast = useToast();
  const pin = useMutation({
    mutationFn: (tier: ComplexityTier | null) => api.routing.pinConversationTier(conversationId, tier),
    onSuccess: (_ok, tier) => toast.success(tier ? `Future turns in this conversation will use ${COMPLEXITY_LABEL[tier]}.` : "The conversation's tier pin was cleared."),
    onError: (err) => toast.error(errorMessage(err)),
  });
  // Only what this decision recorded, or the change just made here: the conversation's current pin is not loaded.
  const current = pin.isSuccess ? pin.variables : pinnedAtTheTime;
  return (
    <section aria-label="Pin this conversation" className="flex flex-col gap-2 rounded-panel border border-line p-3.5">
      <SectionLabel as="h3">Pin this conversation</SectionLabel>
      <p className="m-0 text-[12.5px] text-subtle">
        Treat every later turn in this conversation as one tier, whatever the score says. Only its routing changes; you are not shown the conversation.
        {pinnedAtTheTime && ` At this turn it was pinned to ${COMPLEXITY_LABEL[pinnedAtTheTime]}.`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {COMPLEXITY_ORDER.map((t) => (
          <Button key={t} size="sm" variant={current === t ? "primary" : "secondary"} aria-pressed={current === t} disabled={pin.isPending} onClick={() => pin.mutate(t)}>
            {COMPLEXITY_LABEL[t]}
          </Button>
        ))}
        <Button size="sm" variant="ghost" disabled={pin.isPending} onClick={() => pin.mutate(null)}>
          Clear pin
        </Button>
        {pin.isPending && <span role="status" className="self-center text-[12px] text-subtle">Saving pin…</span>}
      </div>
    </section>
  );
}
