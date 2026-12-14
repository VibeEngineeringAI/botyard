import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { FileUIPart } from "ai";
import { matchChoice, type ChoiceOption } from "./choices.tsx";
import { botModel } from "./modelInfo.ts";
import { steersInGroup, type WhenBusy } from "./steer.ts";
import { ATTACHMENT_BUDGET, AttachmentError, budgetUsed, IMAGE_ACCEPT, MAX_ATTACHMENTS, MESSAGE_LIMIT_BYTES, messageBytes, readAttachment, sizeLabel, type Attachment } from "./attachments.ts";
import type { Bot } from "@botyard/core";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { cn } from "../../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { BotAvatar, Icon, Spinner, Switch } from "../../ui/index.ts";

export interface ComposerSend {
  text: string;
  mentions: string[];
  useComputer?: boolean;
  /** Set when the person asked for the message to wait for the bot's current answer. */
  whenBusy?: WhenBusy;
  /** Images, PDFs and text files sent with the message, as `data:` URLs. Absent when there are none. */
  files?: FileUIPart[];
}

export interface ComposerProps {
  conversationId?: string;
  /** "Atlas" or "Launch room". */
  targetName: string;
  /**
   * Bots that can be @mentioned. In a group chat, the members: a mention picks who answers.
   * In a direct chat, the bots this chat's bot may message: a mention asks it to bring that bot in.
   */
  mentionable: Bot[];
  /** Every bot, to read which one an @Name means where names overlap ("Ops", "Ops Lead"). Defaults to `mentionable`. */
  knownBots?: Bot[];
  /**
   * A group chat: every @Name in the text is sent as `mentions` and decides who answers.
   * In a direct chat only bots picked from the list are sent: Botyard passes the message to each
   * before the chat's bot answers. A typed @Name is left to the bot to judge (it may only be a quote).
   */
  group?: boolean;
  /** The answering bot in a direct chat: shows its model. Whether it uses its computer is set in the bot's settings. */
  bot?: Bot;
  mayManageBot?: boolean;
  /** Not shown by the composer any more (the computer is switched on in the bot's settings); kept so callers need not change. */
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
  /** Optional 1-tap voice call control placed in the composer action bar for thumb reach. */
  voiceControl?: ReactNode;
}

/**
 * Bot ids whose `@Name` appears in the text, in the order they first appear. Where one name
 * starts another ("Ops" and "Ops Lead"), the longest one at a spot is the mention (as on the server).
 */
export function findMentions(text: string, bots: Bot[]): string[] {
  const lower = text.toLowerCase();
  const hits: { id: string; at: number; end: number }[] = [];
  for (const b of bots) {
    const needle = `@${b.name.toLowerCase()}`;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      const before = at === 0 ? "" : lower[at - 1]!;
      const after = lower[at + needle.length] ?? "";
      if (!/[\p{L}\p{N}_]/u.test(before) && !/[\p{L}\p{N}_-]/u.test(after)) hits.push({ id: b.id, at, end: at + needle.length });
    }
  }
  hits.sort((x, y) => x.at - y.at || y.end - x.end);
  const found: string[] = [];
  let covered = -1;
  for (const hit of hits) {
    if (hit.at < covered) continue;
    covered = hit.end;
    if (!found.includes(hit.id)) found.push(hit.id);
  }
  return found;
}

// The name typed so far after an @. Letters, digits and combining marks in any script, so "@É" (typed
// precomposed or as E plus an accent, as some input methods send it) still finds "Équipe".
const MENTION_QUERY = /(^|\s)@([\p{L}\p{M}\p{N}_-]*)$/u;
const MENTION_TAIL = /@[\p{L}\p{M}\p{N}_-]*$/u;
/** Compares typed text with bot names whatever form the accents arrived in. */
const fold = (s: string) => s.normalize("NFC").toLowerCase();

/** Round icon buttons in the composer's toolbar. Their own class list, so nothing fights over the radius. */
const roundButton =
  "inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border p-0 transition-colors touch-target disabled:cursor-not-allowed disabled:opacity-40";

/** Memoized: the thread re-renders on every streamed chunk, and the composer has nothing to redraw then. */
export const Composer = memo(function Composer(props: ComposerProps) {
  if (!props.conversationId) return <ComposerForm {...props} />;
  return <ConversationComposer {...props} conversationId={props.conversationId} />;
});

function ConversationComposer(props: ComposerProps & { conversationId: string }) {
  const { user } = useViewer();
  const draftKey = "botyard.chat.draft." + JSON.stringify([getApiBaseUrl(), user.id, props.conversationId]);
  return <ComposerForm key={draftKey} {...props} draftKey={draftKey} />;
}

/** How long typing must pause before the draft is saved. Leaving the chat, sending or the page going away save at once. */
export const DRAFT_SAVE_DELAY_MS = 400;

/** Writes this chat's draft to session storage, or forgets it when empty. */
function writeDraft(draftKey: string, text: string) {
  try {
    if (text) sessionStorage.setItem(draftKey, text);
    else sessionStorage.removeItem(draftKey);
  } catch {
    // Storage may be blocked or full. Keep the draft in the mounted composer.
  }
}

/**
 * Keeps the draft in session storage without writing on every keystroke: a pause in typing saves it,
 * and so do unmounting (leaving the chat), sending and the page being hidden or closed. An emptied box
 * forgets it at once. `forget` drops it now (the text was sent).
 */
function useDraftSaver(draftKey: string | undefined, text: string) {
  const latest = useRef(text);
  latest.current = text;
  const saved = useRef(text);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (!draftKey || latest.current === saved.current) return;
    saved.current = latest.current;
    writeDraft(draftKey, latest.current);
  }, [draftKey]);
  useEffect(() => {
    if (!draftKey || text === saved.current) return;
    if (!text) {
      flush();
      return;
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, DRAFT_SAVE_DELAY_MS);
  }, [draftKey, text, flush]);
  const forget = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    latest.current = "";
    saved.current = "";
    if (draftKey) writeDraft(draftKey, "");
  }, [draftKey]);
  useEffect(() => {
    if (!draftKey) return;
    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
      flush();
    };
  }, [draftKey, flush]);
  return forget;
}

/** Browsers that size a textarea to its text in CSS (`field-sizing: content`) need no measuring on each keystroke. */
const cssAutoGrow = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

function ComposerForm({ draftKey, targetName, mentionable, knownBots, group = false, bot, mayManageBot, busy, answering, onSend, onStop, disabled, choices, onChoiceMatch, voiceControl }: ComposerProps & { draftKey?: string }) {
  const [text, setText] = useState(() => {
    try {
      return (draftKey && sessionStorage.getItem(draftKey)) || "";
    } catch {
      return "";
    }
  });
  const forgetDraft = useDraftSaver(draftKey, text);
  const [afterAnswer, setAfterAnswer] = useState(false);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  /** Bots chosen from the @ list since the last send (direct chats send only these). */
  const [picked, setPicked] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [reading, setReading] = useState(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (window.matchMedia?.("(pointer: fine)").matches) ref.current?.focus({ preventScroll: true });
  }, []);
  const fileInput = useRef<HTMLInputElement>(null);
  // Files are read one after another, each against what is left of the budget, so the latest list is needed between awaits.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const nextId = useRef(0);
  // Files are read one at a time, across picks, pastes and drops, so each is measured against what the earlier ones left.
  const readQueue = useRef<Promise<void>>(Promise.resolve());
  const inputId = useId();
  const listId = useId();
  const errorId = useId();

  // Grow with content up to ~8 lines (200px). CSS does it where `field-sizing` is supported.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || cssAutoGrow) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const query = useMemo(() => {
    if (!mentionable.length) return null;
    const m = MENTION_QUERY.exec(text.slice(0, caret));
    return m ? fold(m[2]!) : null;
  }, [text, caret, mentionable.length]);
  const options = useMemo(
    () => (query === null || dismissed === text ? [] : mentionable.filter((b) => fold(b.name).startsWith(query))),
    [query, mentionable, dismissed, text],
  );
  const open = options.length > 0;
  const activeIndex = Math.min(active, Math.max(0, options.length - 1));

  const pick = (b: Bot) => {
    setPicked((p) => (p.includes(b.id) ? p : [...p, b.id]));
    // Spliced rather than String.replace, so a name holding "$&" or "$1" goes in as written.
    const head = text.slice(0, caret);
    const before = head.slice(0, MENTION_TAIL.exec(head)?.index ?? head.length) + `@${b.name} `;
    const next = before + text.slice(caret);
    setText(next);
    setActive(0);
    // Set now so the list closes on this render whatever activated the pick.
    setCaret(before.length);
    pendingCaret.current = before.length;
  };
  // Put the caret after the picked name before the browser paints the new text. Waiting a frame
  // would leave the caret at the end, where anything typed in between would land.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = ref.current;
    if (at === null || !el) return;
    pendingCaret.current = null;
    el.focus();
    el.setSelectionRange(at, at);
  });

  const addFiles = (files: readonly File[]) => {
    if (!files.length || disabled) return;
    setAttachError(null);
    setReading((n) => n + files.length);
    for (const file of files) {
      readQueue.current = readQueue.current.then(async () => {
        try {
          if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
            setAttachError(`${file.name} wasn't attached. A message can carry at most ${MAX_ATTACHMENTS} files.`);
            return;
          }
          const added = await readAttachment(file, ATTACHMENT_BUDGET - budgetUsed(attachmentsRef.current), `a${nextId.current++}`);
          attachmentsRef.current = [...attachmentsRef.current, added];
          setAttachments(attachmentsRef.current);
        } catch (error) {
          setAttachError(error instanceof AttachmentError ? error.message : `${file.name} could not be read.`);
        } finally {
          setReading((n) => n - 1);
        }
      });
    }
  };
  const removeAttachment = (id: string) => {
    setAttachError(null);
    attachmentsRef.current = attachmentsRef.current.filter((a) => a.id !== id);
    setAttachments(attachmentsRef.current);
    ref.current?.focus();
  };

  const hasComputer = !!bot?.computer.enabled;
  const steering = (answering?.length ?? 0) > 0;
  // A bot that is answering takes the message into its turn, so sending is never held back for it.
  // Either words or at least one attachment is enough to send.
  const canSend = (text.trim().length > 0 || attachments.length > 0) && reading === 0 && !disabled && (steering || !busy);
  const mentionsNow = useMemo(() => (steering && group ? findMentions(text, mentionable) : []), [steering, group, text, mentionable]);
  // Direct chats: picked bots whose @Name is still in the text. Matched against every bot, so a pick
  // edited into a longer name ("@Ops" to "@Ops Lead") no longer counts.
  const pickedNow = useMemo(
    () => (group ? [] : findMentions(text, knownBots ?? mentionable).filter((id) => picked.includes(id))),
    [group, text, knownBots, mentionable, picked],
  );
  const matched = choices?.length ? matchChoice(text, choices) : null;
  useEffect(() => {
    onChoiceMatch?.(matched);
    // The thread only needs to hear when the pick changes.
  }, [matched]);

  const submit = () => {
    if (!canSend) return;
    // A letter, a number or the start of an option stands for the whole option.
    const outgoing = matched !== null ? choices![matched]!.label : text.trim();
    if (messageBytes(outgoing, attachments.map((a) => a.part)) > MESSAGE_LIMIT_BYTES) {
      setAttachError(attachments.length ? "This message is too long to send with these attachments. Shorten it or remove one." : "This message is too long to send. Shorten it or split it in two.");
      return;
    }
    onSend({
      text: outgoing,
      mentions: group ? findMentions(text, mentionable) : pickedNow,
      // The bot's own settings decide whether it uses its computer; every message from here allows it.
      useComputer: hasComputer ? true : undefined,
      ...(steering && (afterAnswer || pickedNow.length) ? { whenBusy: "queue" as const } : {}),
      ...(attachments.length ? { files: attachments.map((a) => a.part) } : {}),
    });
    setText("");
    // The sent text is no longer a draft, even if the page closes before the next render.
    forgetDraft();
    setPicked([]);
    setCaret(0);
    setAfterAnswer(false);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachError(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // While an input method is composing, Enter, Tab, arrows and Escape belong to its candidate list.
    // Safari sends the confirming Enter after compositionend, flagged only by keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
    // On-screen keyboards have no Shift+Enter, so on touch screens Enter is a new line and the Send button sends.
    if (e.key === "Enter" && !e.shiftKey && !window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) {
      e.preventDefault();
      submit();
    }
  };

  // A pasted screenshot or file becomes an attachment; pasted text stays text.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  };
  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e) || disabled) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDragging(true);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (!hasFiles(e) || disabled) return;
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  };

  const model = botModel(bot);
  // The @ hint does not fit on one line on a phone.
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const steeringBot = group ? answering?.find((b) => b.id === mentionsNow[0]) : answering?.[0];
  const showHint = steeringBot && !afterAnswer && !pickedNow.length && (!group || steersInGroup(mentionsNow, answering ?? []));
  const placeholder = attachments.length
    ? "Add a message, or send as is"
    : mentionable.length && roomy
      ? group
        ? `Message ${targetName} — type @ to mention a bot`
        : `Message ${targetName} — type @ to bring in another bot`
      : `Message ${targetName}`;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="relative flex flex-col gap-1.5 max-shell:px-2.5 max-shell:pb-[max(10px,env(safe-area-inset-bottom))] max-shell:pt-1.5"
    >
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Mention a bot"
          className="absolute bottom-full left-3 z-20 mb-1 flex max-h-60 w-64 flex-col overflow-y-auto rounded-[14px] border border-line bg-surface p-1 shadow-lg"
        >
          {options.map((b, i) => (
            <li
              key={b.id}
              id={`${listId}-${b.id}`}
              role="option"
              aria-selected={i === activeIndex}
              // Keep focus and the caret in the textarea; the pick happens on click, which every
              // pointer, screen reader and voice control sends, and which mousedown alone is not.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(b)}
              onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2 py-1.5 touch-target", i === activeIndex && "bg-sunken")}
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
        <p aria-live="polite" className="m-0 truncate px-3 text-[12px] text-subtle">
          {matched !== null ? (
            <>
              Enter sends <strong className="font-semibold text-ink">{choices[matched]!.label}</strong>
            </>
          ) : (
            `Type ${choices.length === 2 ? "A or B" : `A to ${"ABCDE"[choices.length - 1]}`} to pick an answer, or write your own.`
          )}
        </p>
      ) : null}
      {showHint && (
        <p role="status" className="m-0 flex items-start gap-1.5 px-3 text-[12px] leading-4 text-subtle">
          <Icon.Send size={12} className="mt-0.5 shrink-0" />
          <span>Guide {steeringBot.name}’s current answer.</span>
        </p>
      )}
      <div
        onDragOver={onDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "flex flex-col rounded-[22px] border bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.04),0_4px_16px_-8px_rgb(0_0_0/0.12)] transition-colors focus-within:border-[color-mix(in_srgb,var(--accent)_45%,var(--line))]",
          dragging ? "border-accent border-dashed" : "border-line",
        )}
      >
        {(attachments.length > 0 || reading > 0) && (
          <ul aria-label="Attachments" className="m-0 flex list-none gap-2 overflow-x-auto px-3 pt-3 shell:flex-wrap">
            {attachments.map((a) => (
              <AttachmentChip key={a.id} attachment={a} onRemove={() => removeAttachment(a.id)} />
            ))}
            {reading > 0 && (
              <li className="flex h-14 shrink-0 items-center gap-2 rounded-[14px] border border-line bg-sunken px-3 text-[12px] text-subtle">
                <Spinner size={14} /> Reading…
              </li>
            )}
          </ul>
        )}
        <label htmlFor={inputId} className="sr-only">
          Message {targetName}
        </label>
        <textarea
          ref={ref}
          id={inputId}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={placeholder}
          role={mentionable.length ? "combobox" : undefined}
          aria-expanded={mentionable.length ? open : undefined}
          aria-controls={open ? listId : undefined}
          aria-autocomplete={mentionable.length ? "list" : undefined}
          aria-activedescendant={open ? `${listId}-${options[activeIndex]!.id}` : undefined}
          aria-describedby={attachError ? errorId : undefined}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setCaret(e.target.selectionStart);
            // A pick lasts only while its @Name does: retyping the name later (in a quote, say) is not a pick.
            if (picked.length) {
              const still = findMentions(next, knownBots ?? mentionable);
              setPicked((p) => p.filter((id) => still.includes(id)));
            }
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="block max-h-[200px] min-h-[52px] w-full resize-none border-0 [field-sizing:content] bg-transparent px-4 pb-1 pt-3.5 leading-[1.45] outline-none placeholder:text-subtle max-shell:min-h-11 max-shell:pt-3 max-shell:text-[16px]"
        />
        <div className="flex min-w-0 items-center gap-1.5 px-2 pb-2 pt-1">
          {/* The + button picks images on every screen size. PDFs and text files still come in by paste or drop. */}
          <button
            type="button"
            aria-label="Upload images"
            title="Upload images"
            disabled={disabled}
            onClick={() => fileInput.current?.click()}
            className={cn(roundButton, "border-transparent bg-transparent text-subtle hover:bg-sunken hover:text-ink")}
          >
            <Icon.Plus size={18} />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={IMAGE_ACCEPT}
            tabIndex={-1}
            aria-hidden="true"
            className="hidden"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              // Picking the same file again after removing it should still fire a change.
              e.target.value = "";
              addFiles(files);
            }}
          />
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {roomy && model && bot && (mayManageBot ? (
              <Link to="/chats/bots/$botId/advanced" params={{ botId: bot.id }} title={`${bot.name}’s model, in its advanced settings`}
                className="inline-flex h-[30px] min-w-0 max-w-[260px] items-center rounded-full border border-line px-2.5 font-mono text-[12px] font-medium text-subtle hover:bg-sunken">
                <span className="truncate">{model}</span>
              </Link>
            ) : <span className="truncate font-mono text-[12px] text-subtle">{model}</span>)}
            {steering && bot && <Switch pill checked={afterAnswer} onChange={setAfterAnswer} label="After this answer" />}
            {group && mentionable.length > 0 && <span className="truncate text-[12px] text-subtle max-shell:hidden">Replies from: {mentionable.map((b) => b.name).join(", ")}</span>}
          </div>
          {voiceControl}
          {busy && (
            <button type="button" aria-label="Stop" title="Stop" onClick={onStop} className={cn(roundButton, "border-line bg-surface text-ink hover:bg-sunken")}>
              <Icon.Stop size={16} />
            </button>
          )}
          {(steering || !busy) && (
            <button type="submit" aria-label="Send" title="Send" disabled={!canSend} className={cn(roundButton, "border-accent bg-accent text-on-accent hover:opacity-90")}>
              <Icon.Send size={17} className="-rotate-90" />
            </button>
          )}
        </div>
      </div>
      {attachError && (
        <p id={errorId} role="alert" className="m-0 flex items-start gap-1.5 px-3 text-[12px] leading-4 text-danger">
          <Icon.Alert size={12} className="mt-0.5 shrink-0" />
          <span>{attachError}</span>
        </p>
      )}
    </form>
  );
}

function AttachmentChip({ attachment, onRemove }: { attachment: Attachment; onRemove: () => void }) {
  const { part, kind } = attachment;
  const name = part.filename ?? "File";
  return (
    <li className="group relative flex h-14 max-w-[220px] shrink-0 items-center gap-2.5 rounded-[14px] border border-line bg-sunken pr-8 text-[12px]">
      {kind === "image" ? (
        // A data: URL made on this device from the person's own file: safe to show as is.
        <img src={part.url} alt="" className="size-14 shrink-0 rounded-l-[13px] object-cover" />
      ) : (
        <span className="ml-2.5 flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-surface text-subtle">
          <Icon.File size={18} />
        </span>
      )}
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium text-ink">{name}</span>
        <span className="text-subtle">
          {kind === "pdf" ? "PDF" : kind === "text" ? "Text" : "Image"} · {sizeLabel(part.url.length)}
        </span>
      </span>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        title="Remove"
        onClick={onRemove}
        className="absolute right-1.5 top-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-full border border-line bg-surface p-0 text-subtle hover:text-ink pointer-coarse:size-8"
      >
        <Icon.Close size={12} />
      </button>
    </li>
  );
}
