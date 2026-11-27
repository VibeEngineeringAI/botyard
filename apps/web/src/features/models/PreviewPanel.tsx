import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ComplexityAssessment, ModelChoice, ModelPolicy, ModelProfile, TaskKind } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Card, DefinitionList, Field, Icon, Mono, Pill, Select, Textarea } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { COMPLEXITY_LABEL, METHOD_TEXT, TASKS, TASK_INFO, reasonText, signalFacts } from "./logic.ts";
import { ScoreTrack, type Thresholds } from "./ScoreTrack.tsx";
import { activeBots } from "../bots/archive.tsx";

/** POST /api/models/policies/:id/preview: what this (saved) policy would pick for a pasted request. */
export function PreviewPanel({ policy, profiles, unsaved }: { policy: ModelPolicy; profiles: ReadonlyMap<string, ModelProfile>; unsaved: boolean }) {
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const [text, setText] = useState("");
  const [task, setTask] = useState<TaskKind>("chat");
  const [botId, setBotId] = useState("");
  const preview = useMutation({
    mutationFn: () => api.models.preview(policy.id, { text, task, ...(botId && { botId }) }),
  });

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
            if (text.trim()) preview.mutate();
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
      {preview.data && <AssessmentView assessment={preview.data.assessment} thresholds={policy.complexity.thresholds} candidates={preview.data.candidates} profiles={profiles} />}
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
      {candidates && (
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
