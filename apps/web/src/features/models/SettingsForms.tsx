import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { CompactionSettings, ComplexitySettings, ModelPolicy, ModelProfile, ReviewSettings } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { Card, Input, Switch } from "../../ui/index.ts";
import { enabledProfiles, tokens } from "./logic.ts";
import { ThresholdSlider } from "./ScoreTrack.tsx";

/** Reports which number fields currently hold something that can't be saved. */
export type InvalidReporter = (key: string, invalid: boolean) => void;

/**
 * A count per field key. Bumping a field's count makes its input drop whatever
 * text it holds and show the stored value, even when that value did not change
 * (taking the other admin's version of a field that holds text not yet valid).
 */
export const FieldResets = createContext<Readonly<Record<string, number>>>({});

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

/** Whether `text` is a number the field may pass up, in shown units. */
function accepts(text: string, min: number, max: number, integer: boolean): boolean {
  const n = Number(text);
  return text.trim() !== "" && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n));
}

/** Shown units back to stored units, without float noise such as 57 / 100 = 0.5700000000000001. */
const toStored = (n: number, scale: number) => (scale === 1 ? n : Number((n / scale).toPrecision(12)));

/**
 * An integer (or decimal) input that keeps what was typed while it is not a
 * valid value, shows why, and only passes valid values up. Invalid text stays
 * (and keeps the form from saving) after the field loses focus: it is never
 * swapped for the last valid value, which would save something nobody typed.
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
  const integer = step >= 1;
  const shown = String(Number((value * scale).toPrecision(12)));
  const [text, setText] = useState(shown);
  // Follow the stored value when something else changes it, but never replace
  // what was typed because of a value this field passed up itself.
  const [lastValue, setLastValue] = useState(value);
  const [committed, setCommitted] = useState<number | null>(null);
  if (value !== lastValue) {
    setLastValue(value);
    if (value !== committed) setText(shown);
    // Only the change this field itself just passed up is skipped; any later one is followed.
    setCommitted(null);
  }
  const reset = useContext(FieldResets)[fieldKey] ?? 0;
  const [lastReset, setLastReset] = useState(reset);
  if (reset !== lastReset) {
    setLastReset(reset);
    setText(shown);
    setCommitted(null);
  }
  const valid = accepts(text, min, max, integer);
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
          onBlur={() => {
            // Tidy a valid entry ("05" -> "5"); leave an invalid one for the person to fix.
            if (valid && toStored(Number(text), scale) === value) setText(shown);
          }}
          onChange={(e) => {
            setText(e.target.value);
            if (!accepts(e.target.value, min, max, integer)) return;
            const n = toStored(Number(e.target.value), scale);
            if (n === value) return;
            setCommitted(n);
            onChange(n);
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
  const bandRow = useRef<HTMLDivElement>(null);
  const [bandInvalid, setBandInvalid] = useState(false);
  const reportInvalid = useCallback<InvalidReporter>(
    (key, bad) => {
      if (key === "uncertainBand") setBandInvalid(bad);
      onInvalid(key, bad);
    },
    [onInvalid],
  );
  const setJudge = (judge: ComplexitySettings["judge"]) => {
    // Hiding the band while it holds text that cannot be saved would keep the
    // last valid value typed on the way to it. Stay until it is fixed.
    if (bandInvalid && judge !== "uncertain") {
      bandRow.current?.querySelector<HTMLElement>("input")?.focus();
      return;
    }
    set("judge", judge);
  };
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
              <label key={k} className={cn("flex flex-1 cursor-pointer items-start gap-2.5 rounded-control border px-3 py-2 touch-target", value.judge === k ? "border-accent" : "border-line")}>
                <input type="radio" name={judgeLabel} className="mt-0.5 accent-(--accent)" checked={value.judge === k} onChange={() => setJudge(k)} />
                <span className="flex flex-col">
                  <span className="text-[13px] font-medium">{label}</span>
                  <span className="text-[12px] text-subtle">{hint}</span>
                </span>
              </label>
            ))}
          </div>
          {value.judge === "uncertain" && (
            <div ref={bandRow}>
            <Row label="Unsure means within" hint="Of either threshold. Shown hatched on the track above.">
              <NumberField
                label="Uncertainty band"
                fieldKey="uncertainBand"
                onInvalid={reportInvalid}
                min={0}
                max={0.5}
                step={0.01}
                value={value.uncertainBand}
                onChange={(v) => set("uncertainBand", v)}
                suffix="±"
              />
            </Row>
            </div>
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

/**
 * The periodic review: how often a conversation is looked at, how long it
 * waits for a quiet moment, and how sure the reviewer must be before anything
 * is rewritten.
 */
export function ReviewForm({ value, onChange, onInvalid }: { value: ReviewSettings; onChange: (v: ReviewSettings) => void; onInvalid: InvalidReporter }) {
  const set = <K extends keyof ReviewSettings>(k: K, v: ReviewSettings[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
        Every so often the Review task&rsquo;s model is asked two yes-or-no questions about a conversation: has the bot&rsquo;s manager asked for a lasting change
        its instructions lack, and would a summary serve as well as the older messages? A yes rewrites the start of the prompt, which the model provider then has
        to read in full again instead of from its cache. So a review waits for a quiet moment, when that cache has expired anyway, and acts only on a clear yes.
      </p>
      <Card className="@container px-4 shell:px-5">
        <Row label="Review conversations" hint="Off: instructions change only at setup, and conversations are compacted only when they grow too long.">
          <Switch aria-label="Review conversations" checked={value.enabled} onChange={(v) => set("enabled", v)} />
        </Row>
        <div className={cn(!value.enabled && "opacity-60")}>
          <Row label="Review after" hint="New messages in a conversation before a review is due.">
            <NumberField label="Review after" fieldKey="everyMessages" onInvalid={onInvalid} min={2} max={200} value={value.everyMessages} onChange={(v) => set("everyMessages", v)} suffix="messages" />
          </Row>
          <Row label="Wait for a pause of" hint="A due review runs once the conversation has been quiet this long. Provider caches last about five minutes.">
            <NumberField label="Wait for a pause of" fieldKey="quietSeconds" onInvalid={onInvalid} min={0} max={86_400} value={value.quietSeconds} onChange={(v) => set("quietSeconds", v)} suffix="seconds" />
          </Row>
          <Row label="Stop waiting after" hint="In a conversation that never pauses, review anyway once this many messages have gathered.">
            <NumberField label="Stop waiting after" fieldKey="forceAfterMessages" onInvalid={onInvalid} min={2} max={2000} value={value.forceAfterMessages} onChange={(v) => set("forceAfterMessages", v)} suffix="messages" />
          </Row>
          <Row label="Rewrite instructions when" hint="How sure the reviewer must be that the manager asked for a lasting change.">
            <NumberField label="Rewrite instructions when" fieldKey="instructionsThreshold" step={0.01} onInvalid={onInvalid} min={0} max={100} scale={100} value={value.instructionsThreshold} onChange={(v) => set("instructionsThreshold", v)} suffix="% sure" />
          </Row>
          <Row label="Compact when" hint="How sure the reviewer must be that a summary of the older messages is enough.">
            <NumberField label="Compact when" fieldKey="compactionThreshold" step={0.01} onInvalid={onInvalid} min={0} max={100} scale={100} value={value.compactionThreshold} onChange={(v) => set("compactionThreshold", v)} suffix="% sure" />
          </Row>
          <Row label="Only consider compacting above" hint="Below this many older tokens the saving is not worth the rewrite, so the question is not asked.">
            <NumberField label="Only consider compacting above" fieldKey="minCompactTokens" onInvalid={onInvalid} min={0} max={1_000_000} value={value.minCompactTokens} onChange={(v) => set("minCompactTokens", v)} suffix="tokens" />
          </Row>
        </div>
      </Card>
    </div>
  );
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
            <NumberField label="Compact at" fieldKey="triggerRatio" step={0.01} onInvalid={onInvalid} min={20} max={95} scale={100} value={value.triggerRatio} onChange={(v) => set("triggerRatio", v)} suffix="%" />
          </Row>
          <Row label="Always keep verbatim" hint="The latest messages are never summarised.">
            <NumberField label="Always keep verbatim" fieldKey="keepRecentMessages" onInvalid={onInvalid} min={2} max={100} value={value.keepRecentMessages} onChange={(v) => set("keepRecentMessages", v)} suffix="messages" />
          </Row>
          <Row label="Shorten older tool output to" hint="What the model sees of tool results in the messages a summary kept. Applied when a summary is written, never in between. The stored result is untouched.">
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
