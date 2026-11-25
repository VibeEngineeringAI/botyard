import { useEffect, useId, useState, type ReactNode } from "react";
import type { CompactionSettings, ComplexitySettings, ModelPolicy, ModelProfile } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { Card, Input, Switch } from "../../ui/index.ts";
import { enabledProfiles, tokens } from "./logic.ts";
import { ThresholdSlider } from "./ScoreTrack.tsx";

/** Reports which number fields currently hold something that can't be saved. */
export type InvalidReporter = (key: string, invalid: boolean) => void;

/** A setting: label and one plain line on the left, the control on the right (stacked when narrow). */
function Row({ label, hint, children }: { label: string; hint: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-b border-line py-3.5 last:border-b-0 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between @[640px]:gap-6">
      <div className="flex min-w-0 flex-col">
        <span className="text-[14px]">{label}</span>
        <span className="text-[12px] text-subtle">{hint}</span>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/**
 * An integer (or decimal) input that keeps what was typed while it is not a
 * valid value, shows why, and only passes valid values up.
 */
function NumberField({
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
  label,
  fieldKey,
  onInvalid,
  scale = 1,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  label: string;
  fieldKey: string;
  onInvalid: InvalidReporter;
  /** Shown value = stored value × scale (e.g. 100 for percentages). */
  scale?: number;
}) {
  const id = useId();
  const shown = String(Math.round(value * scale * 1000) / 1000);
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(shown);
  }, [shown, focused]);
  const parsed = Number(text);
  const integer = step >= 1;
  const valid = text.trim() !== "" && Number.isFinite(parsed) && parsed >= min && parsed <= max && (!integer || Number.isInteger(parsed));
  useEffect(() => {
    onInvalid(fieldKey, !valid);
  }, [valid, fieldKey, onInvalid]);
  useEffect(() => () => onInvalid(fieldKey, false), [fieldKey, onInvalid]);
  return (
    <div className="flex flex-col items-start gap-1 @[640px]:items-end">
      <span className="flex items-center gap-2">
        <span className="w-24 shrink-0">
        <Input
          id={id}
          aria-label={label}
          aria-invalid={!valid || undefined}
          aria-describedby={!valid ? `${id}-err` : undefined}
          inputMode={integer ? "numeric" : "decimal"}
          className="text-right font-mono"
          value={text}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n))) onChange(n / scale);
          }}
        />
        </span>
        {/* Always reserve the unit's width so the inputs line up. */}
        <span className="w-16 text-[13px] text-subtle">{suffix}</span>
      </span>
      {!valid && (
        <span id={`${id}-err`} className="text-[12px] text-danger">
          Use {integer ? "a whole number" : "a number"} from {min} to {max}.
        </span>
      )}
    </div>
  );
}

export function ComplexityForm({ value, onChange, onInvalid }: { value: ComplexitySettings; onChange: (v: ComplexitySettings) => void; onInvalid: InvalidReporter }) {
  const set = <K extends keyof ComplexitySettings>(k: K, v: ComplexitySettings[K]) => onChange({ ...value, [k]: v });
  const thresholdsLabel = useId();
  const judgeLabel = useId();
  const off = !value.enabled;
  return (
    <Card className="@container px-4 shell:px-5">
      <Row label="Pick models by complexity" hint="Off: every turn is treated as standard.">
        <Switch aria-label="Pick models by complexity" checked={value.enabled} onChange={(v) => set("enabled", v)} />
      </Row>
      <div className={cn(off && "opacity-60")} aria-disabled={off || undefined}>
        <Row label="Recent messages looked at" hint="How many of the conversation's latest messages are inspected to score a turn.">
          <NumberField label="Recent messages looked at" fieldKey="recentTurns" onInvalid={onInvalid} min={1} max={20} value={value.recentTurns} onChange={(v) => set("recentTurns", v)} />
        </Row>
        <Row label="Earlier conversations looked at" hint="How many of the person's earlier conversations with the bot set the starting tier. 0 turns this off.">
          <NumberField
            label="Earlier conversations looked at"
            fieldKey="recentConversations"
            onInvalid={onInvalid}
            min={0}
            max={20}
            value={value.recentConversations}
            onChange={(v) => set("recentConversations", v)}
          />
        </Row>
        <div className="flex flex-col gap-3 border-b border-line py-3.5">
          <div className="flex flex-col">
            <span id={thresholdsLabel} className="text-[14px]">
              Where the tiers start
            </span>
            <span className="text-[12px] text-subtle">Each turn gets a score from 0 (trivial) to 1 (hardest). Drag the handles, or focus one and use the arrow keys.</span>
          </div>
          <ThresholdSlider labelledBy={thresholdsLabel} value={value.thresholds} band={value.judge === "uncertain" ? value.uncertainBand : undefined} onChange={(t) => set("thresholds", t)} />
        </div>
        <div className="flex flex-col gap-2.5 border-b border-line py-3.5">
          <div className="flex flex-col">
            <span id={judgeLabel} className="text-[14px]">
              Ask the judge model
            </span>
            <span className="text-[12px] text-subtle">The judge is the Classify task's model. It costs a short extra call per turn it is asked.</span>
          </div>
          <div role="radiogroup" aria-labelledby={judgeLabel} className="flex flex-col gap-1.5 @[640px]:flex-row @[640px]:gap-2">
            {(
              [
                ["off", "Never", "Score from the signals only."],
                ["uncertain", "Only when unsure", "When the score is close to a threshold."],
                ["always", "Every turn", "Most accurate, slowest."],
              ] as const
            ).map(([k, label, hint]) => (
              <label key={k} className={cn("flex flex-1 cursor-pointer items-start gap-2.5 rounded-control border border-line px-3 py-2 touch-target", value.judge === k && "border-accent")}>
                <input type="radio" name={judgeLabel} className="mt-0.5 accent-(--accent)" checked={value.judge === k} onChange={() => set("judge", k)} />
                <span className="flex flex-col">
                  <span className="text-[13px] font-medium">{label}</span>
                  <span className="text-[12px] text-subtle">{hint}</span>
                </span>
              </label>
            ))}
          </div>
          {value.judge === "uncertain" && (
            <Row label="Unsure means within" hint="Of either threshold. Shown hatched on the track above.">
              <NumberField
                label="Uncertainty band"
                fieldKey="uncertainBand"
                onInvalid={onInvalid}
                min={0}
                max={0.5}
                step={0.01}
                value={value.uncertainBand}
                onChange={(v) => set("uncertainBand", v)}
                suffix="±"
              />
            </Row>
          )}
        </div>
        <Row label="Step down after" hint="Easier turns in a row before a conversation drops a tier. Stepping up is immediate.">
          <NumberField label="Step down after" fieldKey="stepDownAfter" onInvalid={onInvalid} min={1} max={10} value={value.stepDownAfter} onChange={(v) => set("stepDownAfter", v)} suffix="turns" />
        </Row>
      </div>
    </Card>
  );
}

/** The smallest context window among the enabled profiles chat may use, for the example sentence. */
function smallestChatWindow(tasks: ModelPolicy["tasks"], profiles: ReadonlyMap<string, ModelProfile>): number | undefined {
  const r = tasks.chat;
  if (!r) return undefined;
  const all = [...enabledProfiles(r.simple, profiles), ...enabledProfiles(r.standard, profiles), ...enabledProfiles(r.complex, profiles)];
  return all.length ? Math.min(...all.map((p) => p.contextTokens)) : undefined;
}

export function CompactionForm({
  value,
  onChange,
  onInvalid,
  tasks,
  profiles,
}: {
  value: CompactionSettings;
  onChange: (v: CompactionSettings) => void;
  onInvalid: InvalidReporter;
  tasks: ModelPolicy["tasks"];
  profiles: ReadonlyMap<string, ModelProfile>;
}) {
  const set = <K extends keyof CompactionSettings>(k: K, v: CompactionSettings[K]) => onChange({ ...value, [k]: v });
  const smallest = smallestChatWindow(tasks, profiles);
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
        Compaction never changes or deletes a message. It writes a summary that stands in for older messages when the bot's context is built; everyone in the
        conversation still sees every message.
      </p>
      <Card className="@container px-4 shell:px-5">
        <Row label="Compact long conversations" hint="Off: older messages are sent as they are until the model's window is full.">
          <Switch aria-label="Compact long conversations" checked={value.enabled} onChange={(v) => set("enabled", v)} />
        </Row>
        <div className={cn(!value.enabled && "opacity-60")}>
          <Row
            label="Compact at"
            hint={
              <>
                Of the smallest context window among the models the turn may use.
                {smallest !== undefined && ` For Chat here that is about ${tokens(Math.round(smallest * value.triggerRatio))} of ${tokens(smallest)} tokens.`}
              </>
            }
          >
            <NumberField label="Compact at" fieldKey="triggerRatio" onInvalid={onInvalid} min={20} max={95} scale={100} value={value.triggerRatio} onChange={(v) => set("triggerRatio", v)} suffix="%" />
          </Row>
          <Row label="Always keep verbatim" hint="The latest messages are never summarised.">
            <NumberField label="Always keep verbatim" fieldKey="keepRecentMessages" onInvalid={onInvalid} min={2} max={100} value={value.keepRecentMessages} onChange={(v) => set("keepRecentMessages", v)} suffix="messages" />
          </Row>
          <Row label="Shorten older tool output to" hint="What the model sees of tool results older than the kept messages. The stored result is untouched.">
            <NumberField label="Shorten older tool output to" fieldKey="toolOutputChars" onInvalid={onInvalid} min={200} max={100_000} value={value.toolOutputChars} onChange={(v) => set("toolOutputChars", v)} suffix="chars" />
          </Row>
          <Row label="Summary size" hint="Upper bound on one summary, written by the Summarize task's model.">
            <NumberField label="Summary size" fieldKey="summaryMaxTokens" onInvalid={onInvalid} min={200} max={8000} value={value.summaryMaxTokens} onChange={(v) => set("summaryMaxTokens", v)} suffix="tokens" />
          </Row>
        </div>
      </Card>
    </div>
  );
}
