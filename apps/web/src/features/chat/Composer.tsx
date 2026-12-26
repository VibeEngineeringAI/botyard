import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { FileUIPart } from "ai";
import { matchChoice, type ChoiceOption } from "./choices.tsx";
import { botModel } from "./modelInfo.ts";
import { steersInGroup, type WhenBusy } from "./steer.ts";
import { ATTACHMENT_ACCEPT, ATTACHMENT_BUDGET, AttachmentError, budgetUsed, MAX_ATTACHMENTS, MESSAGE_LIMIT_BYTES, messageBytes, readAttachment, sizeLabel, type Attachment } from "./attachments.ts";
import type { Bot } from "@botyard/core";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { cn } from "../../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Icon, Spinner, Switch } from "../../ui/index.ts";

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
  /** Offer editable prompts in an empty, writable direct chat. */
  showStarters?: boolean;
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

/** Matches touch-only devices where the software keyboard has no Shift+Enter. */
const TOUCH_KEYBOARD_QUERY = "(hover: none) and (pointer: coarse)";
/** Quietly show remaining size budget once a draft reaches 85% of the server limit. */
const NEAR_LIMIT_BYTES = Math.floor(MESSAGE_LIMIT_BYTES * 0.85);
const MESSAGE_LIMIT_KB = Math.floor(MESSAGE_LIMIT_BYTES / 1024);

/** Round icon buttons in the composer's toolbar. Their own class list, so nothing fights over the radius. */
const roundButton =
  "inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border p-0 transition-[background-color,border-color,color,opacity,transform] duration-150 touch-target motion-safe:active:scale-[0.96] disabled:cursor-not-allowed disabled:active:scale-100";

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

const STARTERS = [
  { label: "Make a plan", draft: "Break this goal into three steps and tell me what to do first. My goal is " },
  { label: "Draft a reply", draft: "Help me write a short, friendly reply to this message.\n\n" },
  { label: "Brainstorm", draft: "Suggest five different ideas and explain the trade-offs. I’m working on " },
];

function ComposerForm({ draftKey, showStarters, targetName, mentionable, knownBots, group = false, bot, mayManageBot, busy, answering, onSend, onStop, disabled, choices, onChoiceMatch, voiceControl }: ComposerProps & { draftKey?: string }) {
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
  // The phone's @ button opens the list without writing anything into the draft.
  const [picker, setPicker] = useState<"typing" | "all" | "closed">("typing");
  /** Bots chosen from the @ list since the last send (direct chats send only these). */
  const [picked, setPicked] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [reading, setReading] = useState(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const listboxRef = useRef<HTMLUListElement>(null);
  const mentionButton = useRef<HTMLButtonElement>(null);
  // The @ hint and desktop toolbar metadata do not fit on one line on a phone.
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const isTouch = useMediaQuery(TOUCH_KEYBOARD_QUERY) && typeof matchMedia === "function";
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

  // Grow with content up to ~9 lines on desktop (220px) or ~5 lines on phones (144px) so the
  // thread stays readable above the virtual keyboard. CSS does it where `field-sizing` is supported.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || cssAutoGrow) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, roomy ? 220 : 144)}px`;
  }, [text, roomy]);

  const query = useMemo(() => {
    if (!mentionable.length || disabled || picker === "closed") return null;
    if (picker === "all") return "";
    const m = MENTION_QUERY.exec(text.slice(0, caret));
    return m ? fold(m[2]!) : null;
  }, [text, caret, mentionable.length, disabled, picker]);
  const options = useMemo(
    () => (query === null ? [] : mentionable.filter((b) => fold(b.name).startsWith(query))),
    [query, mentionable],
  );
  const open = options.length > 0;
  useEffect(() => {
    if (!open) return;
    // A touch selection can blur the textarea with no relatedTarget before the option receives its click.
    const dismissOutside = (event: Event) => {
      if (!(event.target instanceof Node) || event.target === ref.current || listboxRef.current?.contains(event.target)) return;
      if (!mentionButton.current?.contains(event.target)) setPicker("closed");
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside, true);
    };
  }, [open]);
  // Reset the highlighted mention to the top match whenever the typed query changes.
  const [prevQuery, setPrevQuery] = useState(query);
  if (prevQuery !== query) {
    setPrevQuery(query);
    if (active !== 0) setActive(0);
  }
  const activeIndex = Math.min(active, Math.max(0, options.length - 1));

  // Keep the keyboard-selected mention visible in long bot lists.
  useEffect(() => {
    if (!open) return;
    const option = options[activeIndex];
    if (!option) return;
    document.getElementById(`${listId}-${option.id}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, options, listId]);

  const pick = (b: Bot) => {
    // Spliced rather than String.replace, so a name holding "$&" or "$1" goes in as written.
    const selection = picker === "all" ? ref.current : null;
    const head = text.slice(0, selection?.selectionStart ?? caret);
    const tail = text.slice(selection?.selectionEnd ?? caret);
    const prefix = selection && !MENTION_QUERY.test(head)
      ? head + (/\S$/.test(head) ? " " : "")
      : head.slice(0, MENTION_TAIL.exec(head)?.index ?? head.length);
    const before = prefix + `@${b.name} `;
    const next = before + (selection ? tail.replace(/^ /, "") : tail);
    // Replacing selected text can remove a previous pick, just like typing over it.
    const retained = selection && picked.length ? findMentions(next, knownBots ?? mentionable) : null;
    setPicked((ids) => [...ids.filter((id) => id !== b.id && (!retained || retained.includes(id))), b.id]);
    setPicker("typing");
    setText(next);
    setActive(0);
    // Set now so the list closes on this render whatever activated the pick.
    setCaret(before.length);
    pendingCaret.current = before.length;
  };
  // Put the caret after the inserted text before the browser paints it. Waiting a frame
  // would leave the caret at the end, where anything typed in between would land.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = ref.current;
    if (at === null || !el) return;
    pendingCaret.current = null;
    el.focus({ preventScroll: true });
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
    // Avoid popping the on-screen keyboard on touch devices when removing an attachment.
    if (!isTouch) ref.current?.focus({ preventScroll: true });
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
    setPicker("typing");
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
      const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
      if (plain && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + d + options.length) % options.length);
        return;
      }
      if (plain && (e.key === "Home" || e.key === "End")) {
        e.preventDefault();
        setActive(e.key === "Home" ? 0 : options.length - 1);
        return;
      }
      if (plain && (e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        pick(options[activeIndex]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPicker("closed");
        return;
      }
    } else if (e.key === "Escape" && attachError) {
      e.preventDefault();
      setAttachError(null);
      return;
    }
    // Cmd/Ctrl+Enter sends everywhere (including tablets with a hardware keyboard).
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      submit();
      return;
    }
    // On-screen keyboards have no Shift+Enter, so on touch screens Enter is a new line and the Send button sends.
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !isTouch) {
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
  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e) || disabled) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e) || disabled) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    // Count nested enter/leave pairs so moving across child elements never drops the highlight.
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    dragDepth.current = 0;
    setDragging(false);
    if (!hasFiles(e) || disabled) return;
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  };
  const onBoxClick = (e: MouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, [role='switch'], [role='listbox']")) return;
    ref.current?.focus({ preventScroll: true });
  };

  const model = botModel(bot);
  const steeringBot = group ? answering?.find((b) => b.id === mentionsNow[0]) : answering?.[0];
  const showHint = steeringBot && !afterAnswer && !pickedNow.length && (!group || steersInGroup(mentionsNow, answering ?? []));
  let placeholder = `Message ${targetName}`;
  if (attachments.length) {
    placeholder = roomy ? "Add a message, or send as is" : "Add a message";
  } else if (!roomy) {
    // Keep the full name in the accessible label even when it won't fit between controls.
    if (group) placeholder = "Message group";
    else if (targetName.length > 8) placeholder = "Message";
  } else if (mentionable.length) {
    placeholder += group ? " — type @ to mention a bot" : " — type @ to bring in another bot";
  }
  const bytes = useMemo(
    () => (attachments.length > 0 || text.length > 10_000 ? messageBytes(text.trim(), attachments.map((a) => a.part)) : 0),
    [text, attachments],
  );
  const showCapacity = bytes >= NEAR_LIMIT_BYTES;
  const overLimit = bytes > MESSAGE_LIMIT_BYTES;
  const usedKb = overLimit
    ? Math.max(MESSAGE_LIMIT_KB + 1, Math.ceil(bytes / 1024))
    : Math.min(MESSAGE_LIMIT_KB, Math.round(bytes / 1024));
  const isDragging = dragging && !disabled;
  const offerStarters = showStarters && bot && !group && !busy && !answering?.length && !disabled && !choices?.length
    && !open && !text && !attachments.length && !reading && !attachError && !isDragging;
  const groupNames = group && mentionable.length > 0 ? mentionable.map((b) => b.name).join(", ") : "";
  const capacity = showCapacity && (
    <span
      title="Message size limit"
      className={cn("ml-auto px-1 font-mono text-[11px] tabular-nums", overLimit ? "font-medium text-danger" : "text-subtle")}
    >
      {usedKb} / {MESSAGE_LIMIT_KB} KB
    </span>
  );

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
          ref={listboxRef}
          id={listId}
          role="listbox"
          aria-label="Mention a bot"
          // The form is the containing block. Leave room above it even with the keyboard open.
          style={{ maxHeight: "clamp(3.5rem, calc(var(--app-height, 100dvh) - 100% - 1rem - env(safe-area-inset-top)), 15rem)" }}
          className="absolute bottom-full left-2 z-20 mb-1.5 flex w-72 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-[14px] border border-line bg-surface p-1 shadow-[0_4px_12px_color-mix(in_srgb,var(--scrim)_20%,transparent),0_12px_28px_-8px_color-mix(in_srgb,var(--scrim)_32%,transparent)] max-shell:left-2.5 max-shell:right-2.5 max-shell:w-auto"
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
              className={cn(
                "flex shrink-0 cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[13.5px] text-ink transition-colors touch-target",
                i === activeIndex ? "bg-sunken" : "hover:bg-sunken/60",
              )}
            >
              <BotBuddy name={b.name} color={b.color} glyph={b.glyph} size={30} />
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-medium leading-[1.3]">{b.name}</span>
                {b.role && <span className="truncate text-[12px] leading-[1.3] text-subtle">{b.role}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {offerStarters && (
        <div role="group" aria-label="Prompt starters" className="flex gap-1.5 max-shell:justify-center-safe max-shell:overflow-x-auto max-shell:overscroll-x-contain max-shell:p-1 shell:flex-wrap shell:justify-center">
          {STARTERS.map(({ label, draft }) => (
            <button
              key={label}
              type="button"
              className="touch-target shrink-0 cursor-pointer rounded-full border border-line bg-surface px-3 py-1.5 text-[13px] font-medium text-subtle hover:border-accent hover:text-accent max-[360px]:px-2"
              onClick={() => {
                setPicker("typing");
                setText(draft);
                setCaret(draft.length);
                pendingCaret.current = draft.length;
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {choices?.length ? (
        <p aria-live="polite" className="m-0 truncate px-3.5 text-[12px] leading-[1.35] text-subtle">
          {matched !== null ? (
            <>
              {isTouch ? "Tap Send for " : "Enter sends "}
              <strong className="font-semibold text-ink">{choices[matched]!.label}</strong>
            </>
          ) : (
            `Type ${choices.length === 2 ? "A or B" : `A to ${"ABCDE"[choices.length - 1]}`} to pick an answer, or write your own.`
          )}
        </p>
      ) : null}
      {showHint && (
        <p role="status" className="m-0 flex items-center gap-1.5 px-3.5 text-[12px] leading-4 text-subtle">
          <Icon.Send size={12} className="shrink-0" />
          <span className="truncate">Guide {steeringBot.name}’s current answer.</span>
        </p>
      )}
      <div
        onClick={onBoxClick}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          "relative flex rounded-[22px] border bg-surface shadow-[0_1px_2px_color-mix(in_srgb,var(--scrim)_12%,transparent),0_6px_18px_-10px_color-mix(in_srgb,var(--scrim)_24%,transparent)] transition-[border-color,box-shadow,background-color] duration-150 max-shell:flex-wrap max-shell:items-end max-shell:gap-0.5 max-shell:rounded-[26px] max-shell:p-1 shell:flex-col",
          disabled
            ? "border-line bg-sunken/70 opacity-75"
            : isDragging
              ? "border-dashed border-accent bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface))] shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_16%,transparent)]"
              : "border-line hover:border-[color-mix(in_srgb,var(--ink)_18%,var(--line))] focus-within:border-[color-mix(in_srgb,var(--accent)_55%,var(--line))] focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_14%,transparent),0_4px_14px_-8px_color-mix(in_srgb,var(--scrim)_22%,transparent)]",
        )}
      >
        {isDragging && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[21px] bg-[color-mix(in_srgb,var(--surface)_84%,transparent)] backdrop-blur-[1px]"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-surface px-3 py-1 text-[12.5px] font-medium text-accent shadow-xs">
              <Icon.Plus size={14} />
              Drop files to attach
            </span>
          </div>
        )}
        {(attachments.length > 0 || reading > 0) && (
          <ul aria-label="Attachments" aria-live="polite" className="m-0 flex list-none gap-2 overflow-x-auto overscroll-x-contain px-3 pb-0.5 pt-3 max-shell:basis-full max-shell:px-1 max-shell:pt-1 shell:flex-wrap">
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
          enterKeyHint={isTouch ? "enter" : "send"}
          role={mentionable.length ? "combobox" : undefined}
          aria-expanded={mentionable.length ? open : undefined}
          aria-controls={open ? listId : undefined}
          aria-autocomplete={mentionable.length ? "list" : undefined}
          aria-activedescendant={open ? `${listId}-${options[activeIndex]!.id}` : undefined}
          aria-describedby={attachError ? errorId : undefined}
          onChange={(e) => {
            const next = e.target.value;
            setPicker("typing");
            setText(next);
            setCaret(e.target.selectionStart);
            if (attachError?.startsWith("This message is too long")) setAttachError(null);
            // A pick lasts only while its @Name does: retyping the name later (in a quote, say) is not a pick.
            if (picked.length) {
              const still = findMentions(next, knownBots ?? mentionable);
              setPicked((p) => p.filter((id) => still.includes(id)));
            }
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onBlur={(e) => {
            if (!open || !e.relatedTarget) return;
            if (e.relatedTarget === mentionButton.current || (e.relatedTarget instanceof Node && listboxRef.current?.contains(e.relatedTarget))) return;
            setPicker("closed");
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="block max-h-[min(220px,calc(var(--app-height,100dvh)*0.36))] min-h-[48px] w-full resize-none overflow-y-auto overscroll-contain border-0 [field-sizing:content] bg-transparent px-4 pb-1 pt-3.5 text-[14px] leading-[1.45] text-ink outline-none placeholder:text-subtle disabled:cursor-not-allowed max-shell:order-2 max-shell:min-w-0 max-shell:flex-1 max-shell:max-h-[min(144px,calc(var(--app-height,100dvh)*0.28),calc(var(--app-height,100dvh)-16rem))] max-shell:min-h-11 max-shell:px-0.5 max-shell:py-2.5 max-shell:text-[16px] max-shell:leading-6 max-shell:placeholder:truncate"
        />
        {!roomy && ((steering && bot) || showCapacity) && (
          <div className="flex basis-full flex-wrap items-center px-1 pt-1">
            {steering && bot && <Switch pill checked={afterAnswer} onChange={setAfterAnswer} label="After this answer" className="whitespace-nowrap" />}
            {capacity}
          </div>
        )}
        <div className="contents min-w-0 items-center gap-1.5 px-2 pb-2 pt-1 shell:flex">
          <button
            type="button"
            aria-label="Attach files"
            title="Attach images, PDFs or text files"
            disabled={disabled}
            onClick={() => fileInput.current?.click()}
            className={cn(roundButton, "border-transparent bg-transparent text-subtle hover:bg-sunken hover:text-ink disabled:opacity-40 max-shell:order-1")}
          >
            <Icon.Plus size={roomy ? 18 : 22} />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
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
          <div className="hidden min-w-0 flex-1 flex-wrap items-center gap-1.5 shell:flex">
            {roomy && model && bot && (mayManageBot ? (
              <Link
                to="/chats/bots/$botId/advanced"
                params={{ botId: bot.id }}
                title={`${bot.name}’s model, in its advanced settings`}
                className="inline-flex h-[30px] min-w-0 max-w-[260px] items-center rounded-full border border-line/80 bg-transparent px-2.5 font-mono text-[12px] font-medium text-subtle transition-colors hover:border-line hover:bg-sunken hover:text-ink hover:no-underline"
              >
                <span className="truncate">{model}</span>
              </Link>
            ) : (
              <span title={model} className="truncate px-1.5 font-mono text-[12px] text-subtle">
                {model}
              </span>
            ))}
            {roomy && steering && bot && (
              <Switch pill checked={afterAnswer} onChange={setAfterAnswer} label="After this answer" className="whitespace-nowrap" />
            )}
            {groupNames && (
              <span title={`Replies from: ${groupNames}`} className="truncate px-1 text-[12px] text-subtle max-shell:hidden">
                Replies from: {groupNames}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 max-shell:order-3 max-shell:gap-0.5">
            <span className="sr-only" aria-live="polite">{overLimit ? "Message is too long. Shorten it before sending." : ""}</span>
            {roomy && capacity}
            {!roomy && mentionable.length > 0 && (
              <button
                ref={mentionButton}
                type="button"
                aria-label="Mention a bot"
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listId : undefined}
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPicker(open ? "closed" : "all");
                  ref.current?.focus({ preventScroll: true });
                }}
                className={cn(roundButton, "border-transparent text-[20px] font-medium disabled:opacity-40", open ? "bg-sunken text-accent" : "text-subtle hover:bg-sunken hover:text-ink")}
              >
                @
              </button>
            )}
            {voiceControl}
            {busy && (
              <button
                type="button"
                aria-label="Stop"
                title="Stop"
                onClick={onStop}
                className={cn(
                  roundButton,
                  "border-line bg-surface text-ink hover:border-[color-mix(in_srgb,var(--ink)_20%,var(--line))] hover:bg-sunken",
                )}
              >
                <Icon.Stop size={16} />
              </button>
            )}
            {(steering || !busy) && (
              <button
                type="submit"
                aria-label="Send"
                title={isTouch ? "Send" : "Send (Enter)"}
                disabled={!canSend}
                className={cn(
                  roundButton,
                  canSend
                    ? "border-accent bg-accent text-on-accent shadow-[0_1px_2px_color-mix(in_srgb,var(--scrim)_28%,transparent)] hover:opacity-90"
                    : "border-transparent bg-sunken text-subtle disabled:opacity-75",
                )}
              >
                <Icon.Send size={17} className="-rotate-90" />
              </button>
            )}
          </div>
        </div>
      </div>
      {attachError && (
        <div className="flex items-start justify-between gap-2 px-3.5">
          <p id={errorId} role="alert" className="m-0 flex min-w-0 items-start gap-1.5 text-[12px] leading-4 text-danger">
            <Icon.Alert size={12} className="mt-0.5 shrink-0" />
            <span className="[overflow-wrap:anywhere]">{attachError}</span>
          </p>
          <button
            type="button"
            aria-label="Dismiss error"
            title="Dismiss"
            onClick={() => {
              setAttachError(null);
              if (!isTouch) ref.current?.focus({ preventScroll: true });
            }}
            className="inline-flex size-6 touch-target shrink-0 cursor-pointer items-center justify-center rounded-full text-subtle transition-colors hover:bg-sunken hover:text-ink"
          >
            <Icon.Close size={11} />
          </button>
        </div>
      )}
    </form>
  );
}

function AttachmentChip({ attachment, onRemove }: { attachment: Attachment; onRemove: () => void }) {
  const { part, kind } = attachment;
  const name = part.filename ?? "File";
  return (
    <li className="group relative flex h-14 max-w-[228px] shrink-0 items-center gap-2.5 overflow-hidden rounded-[14px] border border-line bg-sunken pr-8 text-[12px] transition-colors hover:border-[color-mix(in_srgb,var(--ink)_16%,var(--line))] pointer-coarse:pr-12">
      {kind === "image" ? (
        // A data: URL made on this device from the person's own file: safe to show as is.
        <img src={part.url} alt="" className="h-full w-14 shrink-0 border-r border-line/70 object-cover" />
      ) : (
        <span className="ml-2.5 flex size-9 shrink-0 items-center justify-center rounded-[10px] border border-line/60 bg-surface text-subtle">
          <Icon.File size={17} />
        </span>
      )}
      <span className="flex min-w-0 flex-col">
        <span title={name} className="truncate font-medium leading-[1.3] text-ink">
          {name}
        </span>
        <span className="truncate text-[11.5px] leading-[1.3] tabular-nums text-subtle">
          {kind === "pdf" ? "PDF" : kind === "text" ? "Text" : "Image"} · {sizeLabel(part.url.length)}
        </span>
      </span>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        title="Remove"
        onClick={onRemove}
        className="touch-target group/remove absolute right-1.5 top-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-full p-0 text-subtle hover:text-ink pointer-coarse:right-1 pointer-coarse:top-1/2 pointer-coarse:-translate-y-1/2"
      >
        <span className="inline-flex size-6 items-center justify-center rounded-full border border-line bg-surface transition-colors group-hover/remove:border-[color-mix(in_srgb,var(--ink)_22%,var(--line))] pointer-coarse:size-8">
          <Icon.Close size={12} />
        </span>
      </button>
    </li>
  );
}
