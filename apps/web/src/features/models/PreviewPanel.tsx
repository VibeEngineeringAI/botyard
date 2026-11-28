import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Bot, ComplexityAssessment, ModelChoice, ModelPolicy, ModelProfile, TaskKind } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Card, DefinitionList, Field, Icon, Mono, Pill, Select, Textarea } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { usePolicies } from "./hooks.ts";
import { COMPLEXITY_LABEL, METHOD_TEXT, TASKS, TASK_INFO, effectivePolicy, isTiered, reasonText, withPolicy, signalFacts } from "./logic.ts";
import { ScoreTrack, type Thresholds } from "./ScoreTrack.tsx";
import { activeBots } from "../bots/archive.tsx";

/** Everything a preview result depends on. A result is shown as current only while all of it still matches. */
interface PreviewRun {
  text: string;
  task: TaskKind;
  botId: string;
  /** The saved policy version it was asked of. */
  policyVersion: number;
  /** The profiles, and the chosen bot's model settings, as they were. */
  profiles: string;
  bot: string;
  /** The complexity settings the score was worked out with, drawn with the result even after they change. */
  complexity: ModelPolicy["complexity"];
}

function profilesFingerprint(profiles: ReadonlyMap<string, ModelProfile>): string {
  return JSON.stringify([...profiles.values()].map((p) => [p.id, p.updatedAt, p.enabled, p.provider, p.model]).sort());
}

function botFingerprint(bot: Bot | undefined): string {
  return bot ? JSON.stringify([bot.id, bot.modelPolicyId ?? null, bot.routing ?? null, bot.pinnedTier ?? null]) : "";
}

/** What changed since a result was worked out, in words; empty when it is current. */
export function staleReasons(ran: PreviewRun, now: PreviewRun): string[] {
  const out: string[] = [];
  if (ran.text !== now.text) out.push("the request");
  if (ran.task !== now.task) out.push("the task");
  if (ran.botId !== now.botId) out.push("the bot");
  else if (ran.bot !== now.bot) out.push("the bot's model settings");
  if (ran.policyVersion !== now.policyVersion) out.push("the saved policy");
  if (ran.profiles !== now.profiles) out.push("the model profiles");
  return out;
}

function joinWords(words: string[]): string {
  return words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** POST /api/models/policies/:id/preview: what this (saved) policy would pick for a pasted request. */
export function PreviewPanel({ policy, profiles, unsaved }: { policy: ModelPolicy; profiles: ReadonlyMap<string, ModelProfile>; unsaved: boolean }) {
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const policies = usePolicies();
  const [text, setText] = useState("");
  const [task, setTask] = useState<TaskKind>("chat");
  const [botId, setBotId] = useState("");
  const bot = botId ? bots.data?.items.find((b) => b.id === botId) : undefined;
  const current: PreviewRun = { text, task, botId, policyVersion: policy.updatedAt, profiles: profilesFingerprint(profiles), bot: botFingerprint(bot), complexity: policy.complexity };
  const preview = useMutation({
    mutationFn: (run: PreviewRun) => api.models.preview(policy.id, { text: run.text, task: run.task, ...(run.botId && { botId: run.botId }) }),
  });
  // `variables` is the run that produced `data` (a new run clears the old data until it answers).
  const ran = preview.data ? preview.variables : undefined;
  const stale = ran ? staleReasons(ran, current) : [];
  const ranBot = ran?.botId ? bots.data?.items.find((b) => b.id === ran.botId) : undefined;
  // Which policy the chosen bot really runs on.
  const list = withPolicy(policies.data?.items ?? [], policy);
  const actual = ranBot && policies.data ? effectivePolicy(ranBot, list) : undefined;
  const run = () => {
    if (text.trim()) preview.mutate(current);
  };

  return (
    <div className="@container flex flex-col gap-4">
      <Card className="flex flex-col gap-4 p-4 shell:p-5">
        <p className="m-0 text-[13px] text-subtle">
          Paste a request to see how this policy scores it and which models it would try. The text is used once to work out the score and is not stored.
          {unsaved && " This uses the saved version of the policy: save first to try your changes."}
        </p>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <Field label="Request">
            {({ id }) => (
              <Textarea id={id} className="min-h-[120px]" maxLength={20_000} placeholder="e.g. Refactor this module into three files and add tests…" value={text} onChange={(e) => setText(e.target.value)} />
            )}
          </Field>
          <div className="grid grid-cols-1 gap-3 @[560px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @[560px]:items-end">
            <Field label="Task">
              {({ id }) => (
                <Select id={id} value={task} onChange={(e) => setTask(e.target.value as TaskKind)}>
                  {TASKS.map((t) => (
                    <option key={t} value={t}>
                      {TASK_INFO[t].label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="As bot (optional)">
              {({ id }) => (
                <Select id={id} value={botId} onChange={(e) => setBotId(e.target.value)}>
                  <option value="">No bot: the policy alone</option>
                  {activeBots(bots.data?.items ?? [], [botId]).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <ActionHint reason={!text.trim() && "Enter a message"}>
              <Button type="submit" variant="primary" loading={preview.isPending} disabled={!text.trim()}>
                Try it
              </Button>
            </ActionHint>
          </div>
        </form>
        {preview.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(preview.error)}
          </p>
        )}
      </Card>
      {preview.data && ran && (
        <>
          {stale.length > 0 && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-start gap-2">
                <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                <span>Out of date: {joinWords(stale)} changed since this result. Try it again to see what happens now.</span>
              </span>
              <Button size="sm" onClick={run} disabled={!text.trim()} loading={preview.isPending}>
                Try again
              </Button>
            </div>
          )}
          <div data-testid="preview-result" data-stale={stale.length > 0 || undefined} className={cn("flex flex-col gap-4", stale.length > 0 && "opacity-60")}>
            <p className="m-0 text-[13px] text-subtle">
              {TASK_INFO[ran.task].label} · {ranBot ? `as ${ranBot.name}` : ran.botId ? "as a bot that no longer exists" : "no bot"} · {policy.name}
              {actual && actual.id !== policy.id && `. ${ranBot!.name} actually runs on ${actual.name}; this shows what it would get on ${policy.name}.`}
              {ranBot && policies.data && !actual && `. ${ranBot.name} has no policy in force today; this shows what it would get on ${policy.name}.`}
            </p>
            {!isTiered(ran.task) && (
              <p className="m-0 text-[13px] text-subtle">{TASK_INFO[ran.task].label} is light work: it always uses its Standard list, whatever the tier below says.</p>
            )}
            {isTiered(ran.task) && !ran.botId && ran.complexity.enabled && ran.complexity.judge !== "off" && preview.data.assessment.method === "heuristic" && (
              <p className="m-0 text-[13px] text-subtle">Without a bot the judge model is not asked, so a real turn may score this differently. Pick a bot to include it.</p>
            )}
            <AssessmentView assessment={preview.data.assessment} thresholds={ran.complexity.thresholds} candidates={preview.data.candidates} profiles={profiles} />
          </div>
        </>
      )}
    </div>
  );
}

/** Score, tier, reasons, signals and (optionally) the models in order. Shared with the routing drawer. */
export function AssessmentView({
  assessment,
  thresholds,
  candidates,
  profiles,
}: {
  assessment: ComplexityAssessment;
  thresholds: Thresholds;
  candidates?: ModelChoice[];
  profiles: ReadonlyMap<string, ModelProfile>;
}) {
  const a = assessment;
  return (
    <section aria-label="Result" className="flex flex-col gap-4">
      <Card className="flex flex-col gap-4 p-4 shell:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[14px]">Tier</span>
          <Pill tone="accent">{COMPLEXITY_LABEL[a.tier]}</Pill>
          {a.rawTier !== a.tier && <span className="text-[13px] text-subtle">The score alone gives {COMPLEXITY_LABEL[a.rawTier]}.</span>}
          <span className="ml-auto text-[12px] text-subtle">{METHOD_TEXT[a.method] ?? a.method}</span>
        </div>
        <div className="pt-4">
          <ScoreTrack score={a.score} thresholds={thresholds} />
        </div>
        {a.reasons.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <h3 className="m-0 label-caps">Why</h3>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
              {a.reasons.map((r) => (
                <li key={r} className="flex items-start gap-2">
                  <Icon.ChevronRight size={14} className="mt-0.5 shrink-0 text-subtle" />
                  {reasonText(r)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>
      {candidates && candidates.length === 0 && (
        <Card className="flex flex-col gap-2 p-4 shell:p-5">
          <h3 className="m-0 label-caps">Models it would try, in order</h3>
          <p role="status" className="m-0 text-[13px]">
            None. This policy has no enabled model for this task and there is no pinned model to fall back on, so the turn would fail.
          </p>
        </Card>
      )}
      {candidates && candidates.length > 0 && (
        <Card className="flex flex-col gap-2 p-4 shell:p-5">
          <h3 className="m-0 label-caps">Models it would try, in order</h3>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {candidates.map((c, i) => (
              <li key={`${c.provider}/${c.model}`} className="flex items-baseline gap-2.5 text-[13px]">
                <span className="w-4 shrink-0 text-right font-mono text-[12px] text-subtle">{i + 1}</span>
                <span className="font-medium">{choiceLabel(c, profiles)}</span>
                <Mono className="min-w-0 truncate text-[12px] text-subtle">{c.model}</Mono>
                <span className="ml-auto shrink-0 text-[12px] text-subtle">{i === 0 ? "Tried first" : "Fallback"}</span>
              </li>
            ))}
          </ol>
        </Card>
      )}
      <Card className="flex flex-col gap-2 p-4 shell:p-5">
        <h3 className="m-0 label-caps">Signals</h3>
        <DefinitionList items={signalFacts(a.signals)} />
        <p className="m-0 text-[12px] text-subtle">
          Based on {a.basedOn.messages} message{a.basedOn.messages === 1 ? "" : "s"} and {a.basedOn.conversations} earlier conversation{a.basedOn.conversations === 1 ? "" : "s"}.
        </p>
      </Card>
    </section>
  );
}

/** A profile's name, or what a model outside the policy is. */
export function choiceLabel(c: ModelChoice, profiles: ReadonlyMap<string, ModelProfile>): string {
  const p = c.profileId ? profiles.get(c.profileId) : undefined;
  if (p) return p.label;
  if (c.profileId) return "Deleted profile";
  if (c.provider === "prv_demo" && c.model === "demo") return "Built-in demo model";
  return "Bot's pinned model";
}
