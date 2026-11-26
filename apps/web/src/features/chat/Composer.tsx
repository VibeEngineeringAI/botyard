import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { matchChoice, type ChoiceOption } from "./choices.tsx";
import { botModel } from "./modelInfo.ts";
import { steersInGroup, type WhenBusy } from "./steer.ts";
import type { Bot } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Icon, IconButton, Switch } from "../../ui/index.ts";

export interface ComposerSend {
  text: string;
  mentions: string[];
  useComputer?: boolean;
  /** Set when the person asked for the message to wait for the bot's current answer. */
  whenBusy?: WhenBusy;
}

export interface ComposerProps {
  /** "Atlas" or "Launch room". */
  targetName: string;
  /** Bots that can be @mentioned (group chats). Empty for direct chats. */
  mentionable: Bot[];
  /** The answering bot in a direct chat: shows its model and computer toggle. */
  bot?: Bot;
  computerName?: string;
  /**
   * A bot is answering in this conversation, whether or not this tab reads its stream
   * (another device may have sent the message, or the stream was lost): Stop is offered.
   */
  busy: boolean;
  /**
   * Bots answering right now, here or on the server. While there are any, a
   * message does not wait for them to finish: it reaches the bot at its next step.
   */
  answering?: readonly Bot[] | undefined;
  onSend: (msg: ComposerSend) => void;
  onStop: () => void;
  disabled?: boolean;
  /** Answers the bot is offering right now. Typing a letter, a number or the start of one picks it. */
  choices?: readonly ChoiceOption[] | undefined;
  /** Tells the thread which option the text would pick, so it can light it up. */
  onChoiceMatch?: ((index: number | null) => void) | undefined;
}

/** Bot ids whose `@Name` appears in the text, in the order they first appear. */
export function findMentions(text: string, bots: Bot[]): string[] {
  return bots
    .map((b) => ({ id: b.id, at: text.search(new RegExp(`(^|[^\\w])@${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i")) }))
    .filter((m) => m.at >= 0)
    .sort((x, y) => x.at - y.at)
    .map((m) => m.id);
}

const MENTION_QUERY = /(^|\s)@([\w-]*)$/;

/** What happens to a message sent now, while bots are answering. Shown above the box. */
export function steeringHint(answering: readonly Bot[], group: boolean, mentions: readonly string[], afterAnswer: boolean): string {
  const first = answering[0]?.name ?? "The bot";
  if (!group) return afterAnswer ? `${first} is working. It reads your message after its current answer.` : `${first} is working. It reads your message at its next step.`;
  if (steersInGroup(mentions, answering)) {
    const name = answering.find((b) => b.id === mentions[0])!.name;
    return `${name} reads this at its next step.`;
  }
  return `The bots read your message when they have finished answering. Mention only @${first} to reach it now.`;
}

export function Composer({ targetName, mentionable, bot, computerName, busy, answering, onSend, onStop, disabled, choices, onChoiceMatch }: ComposerProps) {
  const [text, setText] = useState("");
  const [useComputer, setUseComputer] = useState(true);
  const [afterAnswer, setAfterAnswer] = useState(false);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const listId = useId();

  // Grow with content up to ~8 lines.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const query = useMemo(() => {
    if (!mentionable.length) return null;
    const m = MENTION_QUERY.exec(text.slice(0, caret));
    return m ? m[2]!.toLowerCase() : null;
  }, [text, caret, mentionable.length]);
  const options = useMemo(
    () => (query === null || dismissed === text ? [] : mentionable.filter((b) => b.name.toLowerCase().startsWith(query))),
    [query, mentionable, dismissed, text],
  );
  const open = options.length > 0;
  const activeIndex = Math.min(active, Math.max(0, options.length - 1));

  const pick = (b: Bot) => {
    const before = text.slice(0, caret).replace(/@([\w-]*)$/, `@${b.name} `);
    const next = before + text.slice(caret);
    setText(next);
    setActive(0);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(before.length, before.length);
      setCaret(before.length);
    });
  };

  const hasComputer = !!bot?.computer.enabled;
  const steering = (answering?.length ?? 0) > 0;
  // A bot that is answering takes the message into its turn, so sending is never held back for it.
  const canSend = text.trim().length > 0 && !disabled && (steering || !busy);
  const mentionsNow = useMemo(() => (steering && mentionable.length ? findMentions(text, mentionable) : []), [steering, text, mentionable]);
  const matched = choices?.length ? matchChoice(text, choices) : null;
  useEffect(() => {
    onChoiceMatch?.(matched);
    // The thread only needs to hear when the pick changes.
  }, [matched]);

  const submit = () => {
    if (!canSend) return;
    onSend({
      // A letter, a number or the start of an option stands for the whole option.
      text: matched !== null ? choices![matched]!.label : text.trim(),
      mentions: findMentions(text, mentionable),
      useComputer: hasComputer ? useComputer : undefined,
      ...(steering && afterAnswer ? { whenBusy: "queue" as const } : {}),
    });
    setText("");
    setCaret(0);
    setAfterAnswer(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + d + options.length) % options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(options[activeIndex]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(text);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const model = botModel(bot);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="relative flex flex-col gap-2.5 rounded-panel border border-line bg-surface p-3 max-shell:rounded-none max-shell:border-x-0 max-shell:border-b-0 max-shell:px-3 max-shell:pb-[max(12px,env(safe-area-inset-bottom))] max-shell:pt-2"
    >
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Mention a bot"
          className="absolute bottom-full left-3 z-20 mb-1 flex max-h-60 w-64 flex-col overflow-y-auto rounded-panel border border-line bg-surface p-1"
        >
          {options.map((b, i) => (
            <li
              key={b.id}
              id={`${listId}-${b.id}`}
              role="option"
              aria-selected={i === activeIndex}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(b);
              }}
              onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 touch-target", i === activeIndex && "bg-sunken")}
            >
              <BotAvatar color={b.color} glyph={b.glyph} size="sm" />
              <span className="flex min-w-0 flex-col">
                <span className="font-medium">{b.name}</span>
                {b.role && <span className="truncate text-[12px] text-subtle">{b.role}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {choices?.length ? (
        <p aria-live="polite" className="m-0 truncate text-[12px] text-subtle">
          {matched !== null ? (
            <>
              Enter sends <strong className="font-semibold text-ink">{choices[matched]!.label}</strong>
            </>
          ) : (
            `Type ${choices.length === 2 ? "A or B" : `A to ${"ABCDE"[choices.length - 1]}`} to pick an answer, or write your own.`
          )}
        </p>
      ) : null}
      {steering && (
        <p role="status" className="m-0 flex items-start gap-1.5 text-[12px] leading-4 text-subtle">
          <Icon.Send size={12} className="mt-0.5 shrink-0" />
          <span>{steeringHint(answering!, mentionable.length > 0, mentionsNow, afterAnswer)}</span>
        </p>
      )}
      <label htmlFor={inputId} className="sr-only">
        Message {targetName}
      </label>
      <div className="flex items-end gap-2">
        <textarea
          ref={ref}
          id={inputId}
          rows={2}
          value={text}
          disabled={disabled}
          placeholder={mentionable.length ? `Message ${targetName} — type @ to mention a bot` : `Message ${targetName}`}
          role={mentionable.length ? "combobox" : undefined}
          aria-expanded={mentionable.length ? open : undefined}
          aria-controls={open ? listId : undefined}
          aria-autocomplete={mentionable.length ? "list" : undefined}
          aria-activedescendant={open ? `${listId}-${options[activeIndex]!.id}` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          className="max-h-[200px] min-h-11 flex-1 resize-none border-0 bg-transparent py-1 leading-[1.45] outline-offset-4 placeholder:text-subtle max-shell:rounded-panel max-shell:border max-shell:border-line max-shell:bg-sunken max-shell:px-3 max-shell:py-[11px]"
        />
        <span className="flex gap-2 shell:hidden">
          {busy && (
            <IconButton label="Stop" variant="secondary" size="lg" onClick={onStop}>
              <Icon.Stop size={18} />
            </IconButton>
          )}
          {(steering || !busy) && (
            <IconButton label="Send" type="submit" variant="primary" size="lg" disabled={!canSend}>
              <Icon.Send size={18} />
            </IconButton>
          )}
        </span>
      </div>
      <div className={cn("flex flex-wrap items-center gap-2 max-shell:order-first", !model && !hasComputer && !(steering && bot) && "max-shell:hidden")}>
        {model && (
          <span title="Model this bot answers with" className="inline-flex h-[30px] max-w-[260px] items-center truncate rounded-full border border-line bg-surface px-2.5 font-mono text-[12px] font-medium">
            {model}
          </span>
        )}
        {hasComputer && (
          <Switch
            pill
            checked={useComputer}
            onChange={setUseComputer}
            label={
              <span className="truncate">
                <span className="max-shell:hidden">Use computer</span>
                <span className="shell:hidden">Computer</span>
                {computerName && <span className="font-mono max-shell:hidden"> {computerName}</span>}
              </span>
            }
          />
        )}
        {steering && bot && <Switch pill checked={afterAnswer} onChange={setAfterAnswer} label={<span className="truncate">After this answer</span>} />}
        {!bot && mentionable.length > 0 && <span className="text-[12px] text-subtle max-shell:hidden">Replies from: {mentionable.map((b) => b.name).join(", ")}</span>}
        <span className="ml-auto flex gap-2 max-shell:hidden">
          {busy && (
            <Button icon={<Icon.Stop size={14} />} onClick={onStop}>
              Stop
            </Button>
          )}
          {(steering || !busy) && (
            <Button type="submit" variant="primary" disabled={!canSend}>
              Send
            </Button>
          )}
        </span>
      </div>
    </form>
  );
}
