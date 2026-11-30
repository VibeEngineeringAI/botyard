/**
 * A question a bot asks with a few answers to pick from (the `offer_choices`
 * tool). The person clicks one, types its letter or number, starts typing its
 * text, or writes an answer of their own. A pick is sent as an ordinary
 * message with the option's label as its text.
 */
import { createContext, useContext } from "react";
import { cn } from "../../lib/cn.ts";
import { Icon } from "../../ui/index.ts";
import type { ChatMessage } from "./types.ts";
import { toToolView, type ToolView } from "./tools.ts";

export const CHOICES_TOOL = "offer_choices";
export const MAX_CHOICES = 5;
const LETTERS = ["A", "B", "C", "D", "E"] as const;

export interface ChoiceOption {
  label: string;
  detail?: string;
}

export interface Choices {
  toolCallId: string;
  question: string;
  options: ChoiceOption[];
}

/** The question and options of an `offer_choices` call, or null when its input is not (yet) usable. */
export function choicesOf(view: Pick<ToolView, "name" | "toolCallId" | "input">): Choices | null {
  if (view.name !== CHOICES_TOOL) return null;
  const raw = Array.isArray(view.input.options) ? view.input.options : [];
  const options = raw
    .map((o): ChoiceOption | null => {
      const item = o as { label?: unknown; detail?: unknown } | null;
      const label = typeof item?.label === "string" ? item.label.trim() : "";
      const detail = typeof item?.detail === "string" ? item.detail.trim() : "";
      return label ? { label, ...(detail ? { detail } : {}) } : null;
    })
    .filter((o): o is ChoiceOption => o !== null)
    .slice(0, MAX_CHOICES);
  if (options.length < 2) return null;
  return { toolCallId: view.toolCallId, question: typeof view.input.question === "string" ? view.input.question : "", options };
}

/** The choices a message ends its turn with, if any. */
export function choicesIn(message: Pick<ChatMessage, "role" | "parts">): Choices | null {
  if (message.role !== "assistant") return null;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const view = toToolView(message.parts[i]!);
    const choices = view && choicesOf(view);
    if (choices) return choices;
  }
  return null;
}

/**
 * Which option a typed answer picks: its letter ("b", "B.", "b)"), its number
 * ("2"), its whole text, or the start of exactly one option's text (two
 * characters or more). Null when the person is writing something of their own.
 */
export function matchChoice(text: string, options: readonly ChoiceOption[]): number | null {
  const typed = text.trim().toLowerCase();
  if (!typed) return null;
  const short = /^\(?([a-e]|[1-5])[.)]?$/.exec(typed)?.[1];
  if (short) {
    const index = /\d/.test(short) ? Number(short) - 1 : short.charCodeAt(0) - 97;
    return index < options.length ? index : null;
  }
  const labels = options.map((o) => o.label.toLowerCase());
  const exact = labels.indexOf(typed);
  if (exact >= 0) return exact;
  if (typed.length < 2) return null;
  const starts = labels.flatMap((label, index) => (label.startsWith(typed) ? [index] : []));
  return starts.length === 1 ? starts[0]! : null;
}

export interface ChoiceState {
  /** The call still waiting for an answer: only the newest message of an idle chat can be answered. */
  activeToolCallId?: string | undefined;
  /** The option the text in the composer would pick. */
  highlighted: number | null;
  /** What was answered to earlier calls, by tool call id. */
  answers: ReadonlyMap<string, string>;
  choose: (label: string) => void;
}

const none: ChoiceState = { highlighted: null, answers: new Map(), choose: () => {} };
export const ChoiceContext = createContext<ChoiceState>(none);

/** What each earlier `offer_choices` call was answered with: the text of the person's next message. */
export function choiceAnswers(messages: readonly ChatMessage[], previous?: Map<string, string>): Map<string, string> {
  const answers = new Map<string, string>();
  messages.forEach((message, index) => {
    const choices = choicesIn(message);
    const next = choices && messages.slice(index + 1).find((m) => m.role === "user");
    if (!choices || !next) return;
    const text = next.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
    if (text) answers.set(choices.toolCallId, text);
  });
  if (previous?.size === answers.size && [...answers].every(([id, label]) => previous.get(id) === label)) return previous;
  return answers;
}

export function ChoiceCard({ view }: { view: ToolView }) {
  const state = useContext(ChoiceContext);
  const choices = choicesOf(view);
  // Still streaming in, or malformed: nothing to pick yet.
  if (!choices) return null;
  const active = state.activeToolCallId === choices.toolCallId;
  const answer = state.answers.get(choices.toolCallId);
  const picked = answer === undefined ? -1 : choices.options.findIndex((o) => o.label.toLowerCase() === answer.toLowerCase());
  return (
    <div role="group" aria-label={choices.question || "Choose an answer"} className="flex max-w-[560px] flex-col gap-2">
      {choices.question && <p className="m-0 font-medium">{choices.question}</p>}
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {choices.options.map((option, index) => {
          const chosen = index === picked;
          const lit = active && state.highlighted === index;
          return (
            <li key={index}>
              <button
                type="button"
                disabled={!active}
                aria-pressed={chosen || undefined}
                onClick={() => state.choose(option.label)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-control border bg-surface px-3 py-2 text-left touch-target",
                  active ? "cursor-pointer border-line hover:border-accent hover:bg-sunken" : "cursor-default border-line",
                  lit && "border-accent outline outline-1 outline-accent",
                  chosen && "border-accent",
                  !active && !chosen && "text-subtle",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-px flex size-5 shrink-0 items-center justify-center rounded-[5px] border border-line font-mono text-[11px] font-semibold",
                    (chosen || lit) && "border-accent bg-accent text-surface",
                  )}
                >
                  {chosen ? <Icon.Check size={12} /> : LETTERS[index]}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="break-words text-[14px] font-medium">{option.label}</span>
                  {option.detail && <span className="break-words text-[12px] text-subtle">{option.detail}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      {active && <p className="m-0 text-[12px] text-subtle">Pick one, type its letter, or write your own answer below.</p>}
    </div>
  );
}

/** The line a bot's `finish_setup` call leaves in the thread. */
export function SetupLine({ view }: { view: ToolView }) {
  const output = view.output as { purpose?: unknown } | undefined;
  const purpose = typeof output?.purpose === "string" ? output.purpose : typeof view.input.purpose === "string" ? view.input.purpose : "";
  const failed = view.state === "output-error";
  const done = view.state === "output-available";
  return (
    <div role="note" className="flex items-start gap-2 text-[13px] text-subtle">
      <Icon.Check size={15} className="mt-0.5 shrink-0" />
      <span>
        {failed ? "Couldn't save what it learned. It will try again." : done ? "Set up. " : "Saving what it learned… "}
        {done && purpose && <span className="text-ink">{purpose}</span>}
      </span>
    </div>
  );
}
