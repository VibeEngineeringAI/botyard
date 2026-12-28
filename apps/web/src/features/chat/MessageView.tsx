import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Link } from "@tanstack/react-router";
import { Children, isValidElement, memo, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Streamdown, defaultComponents, type Components, type LinkSafetyConfig } from "streamdown";
import type { Bot, Conversation } from "@botyard/core";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { clickableUrl } from "../../lib/remoteMedia.ts";
import { BotAvatar, Button, Drawer, Icon, IconButton, Menu, SafeImage, Spinner, useToast, UserAvatar } from "../../ui/index.ts";
import { ImageActions } from "../../ui/ImageActions.tsx";
import { inlineImageSrc } from "../../lib/remoteMedia.ts";
import { useHideBotActivity } from "../../lib/botActivity.ts";
import { ChatImageActions, ImageInsideLink } from "../../ui/SafeImage.tsx";
import { DetailKey, useDetailOpen } from "./detailState.ts";
import { ApprovalAnchor } from "./ApprovalAnchor.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { answerModel } from "./modelInfo.ts";
import { ToolCall, type ToolContext } from "./ToolCall.tsx";
import { botyardDataPart, isActivity, isToolPart, toToolView, type ToolView } from "./tools.ts";
import { UnavailableContent, unavailableReason } from "./unavailable.tsx";
import { messageText, type ChatMessage, type ChatPart, type ResolvedAuthor } from "./types.ts";

export interface MessageViewProps {
  conversationId?: string;
  message: ChatMessage;
  author: ResolvedAuthor;
  bots: ReadonlyMap<string, Bot>;
  /** Display name of the authoring bot's computer. */
  computerName?: string;
  /** True while this message is still streaming in. */
  streaming?: boolean;
  showThinking?: boolean;
  /** Group chats: "bot turn 2 of 3". */
  turnLabel?: string;
  /** Group chats: show the bot's role next to its name. */
  showRole?: boolean;
  /** Names to highlight as @mentions in user text. */
  mentionNames?: string[];
  onApproval?: (view: ToolView, approved: boolean) => Promise<void>;
  /** Set when approvals can't be answered in this chat: shown instead of Approve and Deny. */
  approvalsBlocked?: string;
  /** Pending-approval metadata from the conversation, for provenance and expiry countdown. */
  awaitingApproval?: Conversation["awaitingApproval"];
  /** Group chats: the name of the other person who wrote this user message (absent for your own). */
  personName?: string;
  /** Group chats: name of the participant whose live voice call submitted this bot transcript. */
  voiceReportedByName?: string;
  /** Stored messages only: pins or unpins the message in the bot's memory. */
  onTogglePin?: (update: { messageId: string; pinned: boolean }) => void;
}

export const MessageView = memo(function MessageView(props: MessageViewProps) {
  const { message, author } = props;
  if (author.type === "user") return <ChatImageActions value={true}><UserMessage {...props} /></ChatImageActions>;
  if (author.type === "system") {
    // The server could not read this note's stored content: say so, as for any other message.
    const lost = message.parts.map(unavailableReason).find((reason) => reason !== null);
    if (lost) return <UnavailableContent messageId={message.id} reason={lost} />;
    const handoff = handoffResultOf(message.parts);
    if (handoff) return <HandoffNote result={handoff} text={textOf(message.parts)} bots={props.bots} at={message.metadata?.createdAt} />;
    return <SystemNotice text={textOf(message.parts)} at={message.metadata?.createdAt} />;
  }
  return <ChatImageActions value={true}><BotMessage {...props} bot={author.bot} /></ChatImageActions>;
});

interface HandoffResult {
  for: string;
  botId: string;
  /** `asking` until the bot has answered (or could not). */
  state?: "asking" | "done";
  ok: boolean;
  conversationId?: string;
}

/** A Botyard note answering a bot picked with @ (see the server's handoff.ts). */
export function handoffResultOf(parts: ChatPart[]): HandoffResult | undefined {
  const part = parts.find((p) => p.type === "data-botyard-handoff-result") as { data?: Partial<HandoffResult> } | undefined;
  const data = part?.data;
  return data && typeof data.botId === "string" && typeof data.ok === "boolean" ? (data as HandoffResult) : undefined;
}

/**
 * A picked bot's reply, passed back into this chat: who answered, what it said, and a link to
 * the two bots' own chat. The note's text is written for the chat's bot; the reply is what
 * follows its first blank line.
 */
function HandoffNote({ result, text, bots, at }: { result: HandoffResult; text: string; bots: ReadonlyMap<string, Bot>; at?: number }) {
  const bot = bots.get(result.botId);
  const name = bot?.name ?? "A bot";
  const split = text.indexOf("\n\n");
  const reply = result.ok && split >= 0 ? text.slice(split + 2).trim() : "";
  if (result.state === "asking") {
    return (
      <div role="status" className="flex items-center gap-2 text-[13px] text-subtle">
        {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} size="xs" /> : <Icon.Handoff size={14} />}
        <Spinner size={12} className="text-busy" />
        Asking {name}…
      </div>
    );
  }
  return (
    <section aria-label={result.ok ? `${name} replied` : `${name} could not answer`} className="flex flex-col gap-2 rounded-panel border border-line bg-surface px-3.5 py-3">
      <header className="flex items-center gap-2 text-[12.5px] text-subtle">
        {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} size="xs" /> : <Icon.Handoff size={14} />}
        <span className="min-w-0 flex-1 truncate">
          <strong className="font-semibold text-ink">{name}</strong> {result.ok ? "replied to your message" : "could not answer"}
        </span>
        {at && <LocalTime at={at} className="font-mono text-[12px]" />}
      </header>
      {result.ok ? (
        <div className="md text-[14px]">
          <Streamdown components={markdownComponents} mode="static" controls={false} lineNumbers={false} linkSafety={markdownLinkSafety}>
            {reply}
          </Streamdown>
        </div>
      ) : (
        <p className="m-0 text-[13px] text-subtle">{text}</p>
      )}
      {result.conversationId && (
        <Link to="/chats/$conversationId" params={{ conversationId: result.conversationId }} className="self-start text-[12.5px]">
          Open the bots&rsquo; conversation
        </Link>
      )}
    </section>
  );
}

function textOf(parts: ChatPart[]): string {
  return parts.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
}

function UserMessage({ message, mentionNames = [], onTogglePin, personName }: MessageViewProps) {
  if (personName) return <OtherPersonMessage message={message} mentionNames={mentionNames} onTogglePin={onTogglePin} personName={personName} />;
  return (
    <div className="group flex items-start justify-end gap-1.5">
      <MessageMenu message={message} onTogglePin={onTogglePin} label="your message" />
      <div className="flex max-w-[min(560px,85%)] flex-col items-end gap-2">
        {(message.metadata?.pinned || message.metadata?.voice) && (
          <div className="flex items-center gap-2">
            {message.metadata?.voice && <VoiceMarker />}
            {message.metadata?.pinned && <PinMarker />}
          </div>
        )}
        {message.parts.map((p, i) =>
          p.type === "text" ? (
            p.text.trim() ? (
              <div key={i} className="whitespace-pre-wrap break-words rounded-panel border border-line bg-surface px-3.5 py-2.5">
                <Mentions text={p.text} names={mentionNames} />
              </div>
            ) : null
          ) : p.type === "file" ? (
            <FileCard key={i} part={p} />
          ) : unavailableReason(p) ? (
            <UnavailableContent key={i} messageId={message.id} reason={unavailableReason(p)!} />
          ) : null,
        )}
      </div>
    </div>
  );
}

/** Someone else's message in a group chat: on the left, with their name. */
function OtherPersonMessage({ message, mentionNames = [], onTogglePin, personName }: Pick<MessageViewProps, "message" | "mentionNames" | "onTogglePin"> & { personName: string }) {
  const at = message.metadata?.createdAt;
  return (
    <article aria-label={`${personName} said`} className="group flex gap-3">
      <UserAvatar initials={initialsOf(personName)} />
      <div className="flex min-w-0 max-w-[min(560px,85%)] flex-col gap-2">
        <div className="flex items-center gap-x-2 shell:flex-wrap shell:items-baseline">
          <strong className="font-semibold max-shell:truncate">{personName}</strong>
          {at && <LocalTime at={at} className="font-mono text-[12px] text-subtle" />}
          {message.metadata?.voice && <VoiceMarker />}
          {message.metadata?.pinned && <PinMarker />}
          <MessageMenu message={message} onTogglePin={onTogglePin} label={`${personName}'s message`} />
        </div>
        {message.parts.map((p, i) =>
          p.type === "text" ? (
            p.text.trim() ? (
              <div key={i} className="self-start whitespace-pre-wrap break-words rounded-panel border border-line bg-surface px-3.5 py-2.5">
                <Mentions text={p.text} names={mentionNames} />
              </div>
            ) : null
          ) : p.type === "file" ? (
            <FileCard key={i} part={p} />
          ) : unavailableReason(p) ? (
            <UnavailableContent key={i} messageId={message.id} reason={unavailableReason(p)!} />
          ) : null,
        )}
      </div>
    </article>
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : "")).toUpperCase() || "?";
}

/** Highlights `@Name` for known names. */
export function Mentions({ text, names }: { text: string; names: string[] }) {
  if (!names.length) return <>{text}</>;
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const re = new RegExp(`@(${escaped.join("|")})\\b`, "gi");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <span key={m.index} className="font-medium text-accent">
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return <>{out}</>;
}

/**
 * A notice from Botyard (role "system"). The group turn-limit notice gets the
 * dashed "waiting for you" treatment; anything else is a centred note.
 */
function SystemNotice({ text, at }: { text: string; at?: number }) {
  if (!/waiting for you/i.test(text)) return <SystemNote text={text} at={at} />;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2.5 rounded-panel border border-dashed border-line bg-sunken px-3.5 py-2.5 text-[13px]">
      <Icon.Pause size={16} className="text-subtle" />
      <span className="flex-1">
        <strong className="font-semibold">Bot turn limit reached</strong> — waiting for you. Bots won't reply to each other again until you post.
      </span>
      {at && <LocalTime at={at} className="font-mono text-[12px] text-subtle" />}
    </div>
  );
}

export function SystemNote({ text, at }: { text: string; at?: number }) {
  return (
    <div role="note" className="flex items-center gap-2.5 text-[13px] text-subtle">
      <span className="h-px flex-1 bg-line" />
      <span className="text-center">{text}</span>
      {at && <LocalTime at={at} className="font-mono text-[12px]" />}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

function BotMessage({ message, bot, bots, conversationId, computerName, streaming, showThinking = true, turnLabel, showRole, onApproval, approvalsBlocked, awaitingApproval, voiceReportedByName, onTogglePin }: MessageViewProps & { bot: Bot | undefined }) {
  const name = bot?.name ?? "Bot";
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const model = answerModel(message.metadata, bot);
  const at = message.metadata?.createdAt;
  const origin = message.parts.find((part) => part.type === "data-botyard-stream-row");
  const detailRow = origin && "data" in origin && typeof origin.data === "string" ? origin.data : message.id;
  // One object while these stay the same, so finished parts of a streaming answer skip their redraw.
  const ctx = useMemo<ToolContext>(
    () => ({ bot, computerName, bots, conversationId, ...(approvalsBlocked ? { approvalsBlocked } : {}) }),
    [bot, computerName, bots, conversationId, approvalsBlocked],
  );
  const lastIndex = message.parts.length - 1;
  const lastPart = message.parts[lastIndex];
  const hideActivity = useHideBotActivity();
  const leftOut = (part: ChatPart) => hideActivity && isActivityPart(part);
  // With the bot's working left out, an answer that is nothing else would be a name over an empty space.
  const onlyActivity = hideActivity && !streaming && !message.metadata?.incomplete
    && message.parts.some(isActivityPart) && message.parts.every((part) => isActivityPart(part) || showsNothing(part));
  const status = showThinking && streaming && (!lastPart || showsNothing(lastPart) || leftOut(lastPart))
    ? <Thinking label={lastPart && isToolPart(lastPart) ? "Working" : "Thinking"} />
    : null;
  const stretches = stretchesOf(message.parts, leftOut, !!status);
  let reasoningIndex = 0;
  const partIds = message.parts.map((p, i) => (p.type === "reasoning" ? `reasoning-${reasoningIndex++}` : partKey(p, i)));
  const role = showRole ? bot?.role : undefined;
  const modelDetail = model && (
    <span
      className={roomy ? "min-w-0 truncate font-mono text-[12px] text-subtle" : "break-all font-mono text-[12px] text-subtle"}
      title={[model.fellBack ? "A fallback model answered" : "Model", model.provider && `provider ${model.provider}`].filter(Boolean).join(" · ")}
    >
      {model.model}{model.fellBack && " (fell back)"}{model.tokens !== undefined && ` · ${model.tokens.toLocaleString("en-US")} tokens`}
    </span>
  );
  const mobileDetails = !roomy && (role || turnLabel || model) ? (
    <>
      {(role || turnLabel) && <span>{[role, turnLabel].filter(Boolean).join(" · ")}</span>}
      {modelDetail}
    </>
  ) : undefined;
  const header = (
    <div className="flex items-center gap-x-2 gap-y-0.5 shell:flex-wrap shell:items-baseline">
      <strong className="font-semibold max-shell:truncate">{name}</strong>
      {roomy && role && <span className="text-[12px] text-subtle">{role}</span>}
      {at && <LocalTime at={at} className="shrink-0 font-mono text-[12px] text-subtle" />}
      {roomy && modelDetail}
      {message.metadata?.voice && <VoiceMarker reportedBy={voiceReportedByName} />}
      {message.metadata?.pinned && <PinMarker />}
      <span className="ml-auto flex items-center gap-1.5 max-shell:shrink-0">
        {roomy && turnLabel && <span className="font-mono text-[12px] text-subtle">{turnLabel}</span>}
        {(!streaming || mobileDetails) && (
          <MessageMenu
            message={message}
            onTogglePin={onTogglePin}
            label={`${name}'s message`}
            detailsOnly={streaming}
            details={mobileDetails}
          />
        )}
      </span>
    </div>
  );
  // One message per stretch: the first carries the answer's details and menu, the rest only say who is speaking.
  return stretches.map((stretch, n) => {
    const last = n === stretches.length - 1;
    return (
      <article key={n} aria-label={`${name} said`} className="group flex gap-3">
        {bot ? <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={32} mood={streaming && last ? "working" : "idle"} /> : <span className="size-8 shrink-0 rounded-control bg-sunken" aria-hidden="true" />}
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          {n === 0 ? header : <strong className="font-semibold max-shell:truncate">{name}</strong>}
          {stretch.map((i) => {
            const p = message.parts[i]!;
            const key = `botyard.chat.detail.${JSON.stringify([detailRow, partIds[i]])}`;
            return (
              <DetailKey key={key} value={key}>
                {unavailableReason(p) ? (
                  <UnavailableContent messageId={message.id} reason={unavailableReason(p)!} />
                ) : (
                  <PartView part={p} ctx={ctx} botName={name} streaming={!!streaming && i === lastIndex} onApproval={onApproval} awaitingApproval={awaitingApproval} />
                )}
              </DetailKey>
            );
          })}
          {last && status}
          {last && onlyActivity && <p className="m-0 text-[13px] text-subtle">Worked without writing a reply.</p>}
          {last && message.metadata?.incomplete && !streaming && !message.parts.some((p) => p.type === "data-botyard-status") && (
            <IncompleteMarker reason="error" />
          )}
        </div>
      </article>
    );
  });
}

/**
 * The parts of an answer that go on screen, by index, as the messages it is shown as. With the bot's working left
 * out, an answer that speaks, goes off to work and speaks again would run together as one long message, so it
 * breaks where the work was: each stretch reads as a message of its own. `waiting` adds a stretch for the status
 * of work that is still going on after something was said, which the next thing said then fills.
 */
function stretchesOf(parts: ChatPart[], leftOut: (part: ChatPart) => boolean, waiting: boolean): number[][] {
  const stretches: number[][] = [[]];
  // Whether the current stretch shows anything yet, and whether work was left out since it last did.
  let shown = false;
  let worked = false;
  parts.forEach((part, i) => {
    if (leftOut(part)) {
      if (shown) worked = true;
      return;
    }
    if (!showsNothing(part)) {
      if (worked) stretches.push([]);
      worked = false;
      shown = true;
    }
    stretches[stretches.length - 1]!.push(i);
  });
  if (waiting && worked) stretches.push([]);
  return stretches;
}

function PinMarker() {
  return (
    <span className="inline-flex items-center gap-1 text-[12px] text-accent" title="Always kept in the bot's memory">
      <Icon.Pin size={12} />
      Pinned
    </span>
  );
}

function VoiceMarker({ reportedBy }: { reportedBy?: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[12px] text-subtle"
      title={reportedBy ? `From ${reportedBy}'s live voice call` : "From a live voice call"}
    >
      <Icon.Mic size={12} />
      {reportedBy ? `Voice · via ${reportedBy}` : "Voice"}
    </span>
  );
}

/** The per-message menu. Hidden until hover or focus on pointer devices; always shown on touch screens. */
function MessageMenu({ message, onTogglePin, label, details, detailsOnly }: Pick<MessageViewProps, "message" | "onTogglePin"> & { label: string; details?: ReactNode; detailsOnly?: boolean | undefined }) {
  const toast = useToast();
  const hasText = message.parts.some((part) => part.type === "text" && part.text.length > 0);
  const [open, setOpen] = useState(false);
  if (!details && !onTogglePin && !hasText) return null;
  const pinned = !!message.metadata?.pinned;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(messageText(message));
      toast.success("Text copied.");
    } catch {
      toast.error("Couldn’t copy the text.");
    }
  };
  const items = [
    ...(onTogglePin ? [{
      label: pinned ? "Stop always keeping in the bot's memory" : "Always keep in the bot's memory",
      onSelect: () => onTogglePin({ messageId: message.id, pinned: !pinned }),
    }] : []),
    ...(hasText ? [{ label: "Copy text", onSelect: copy }] : []),
  ];
  if (details) {
    return (
      <>
        <IconButton label={`Actions for ${label}`} size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <Icon.More size={16} />
        </IconButton>
        <Drawer side="bottom" title="Message details" open={open} onClose={() => setOpen(false)}>
          <div className="flex flex-col items-start gap-2 p-4 text-[13px] text-subtle">
            {details}
            {!detailsOnly && items.map((item) => (
              <Button key={item.label} variant="ghost" onClick={() => { setOpen(false); item.onSelect(); }}>{item.label}</Button>
            ))}
          </div>
        </Drawer>
      </>
    );
  }
  return (
    <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
      <Menu
        trigger={
          <IconButton label={`Actions for ${label}`} size="sm">
            <Icon.More size={16} />
          </IconButton>
        }
        items={items}
      />
    </span>
  );
}

function partKey(p: ChatPart, i: number): string {
  const id = (p as { toolCallId?: string }).toolCallId;
  return id ? `tool-${id}` : `${p.type}-${i}`;
}

/**
 * Parts that put nothing on screen: a step boundary, text or reasoning with nothing in it (models
 * that keep their reasoning to themselves still send the part, empty), and provider extras.
 * While an answer streams and its newest part is one of these, the bot is shown as thinking.
 */
function showsNothing(part: ChatPart): boolean {
  if (part.type === "text" || part.type === "reasoning") return !part.text.trim();
  if (part.type === "data-webhook-run") return !webhookRunId(part);
  if (part.type === "data-takeover") return !botyardDataPart(part);
  if (part.type === "file" || part.type === "source-url" || part.type === "data-botyard-status" || part.type === "data-botyard-note" || unavailableReason(part)) return false;
  return !isToolPart(part);
}

/** The bot's working: reasoning, and tool calls that are neither shown for their result nor asked about. */
function isActivityPart(part: ChatPart): boolean {
  if (part.type === "reasoning") return !!part.text.trim();
  const view = toToolView(part);
  return !!view && isActivity(view);
}

/** The run behind a webhook report (see the server's webhooks/chat-result.ts). */
function webhookRunId(part: ChatPart): string | undefined {
  const data = "data" in part ? (part.data as { conversationId?: unknown } | undefined) : undefined;
  return typeof data?.conversationId === "string" && data.conversationId ? data.conversationId : undefined;
}

export function Thinking({ label = "Thinking" }: { label?: string }) {
  return (
    <span role="status" className="inline-flex items-center gap-2 text-[13px] text-subtle">
      <Spinner size={12} className="text-busy" />
      {label}…
    </span>
  );
}

function linkedImages(children: ReactNode): { src: string; alt?: string }[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ src?: string; alt?: string; children?: ReactNode }>(child)) return [];
    const src = inlineImageSrc(child.props.src) ?? clickableUrl(child.props.src)?.href;
    return src ? [{ src, alt: child.props.alt }] : linkedImages(child.props.children);
  });
}

/** Markdown images follow the same rule as attachments: only carried or same-server images load by themselves. */
const markdownComponents: Components = {
  a: (props) => <span className="group/image inline-flex flex-col items-start"><ImageInsideLink value={true}><defaultComponents.a {...props} /></ImageInsideLink>{linkedImages(props.children).map((image, index) => <ImageActions key={index} src={image.src} name={image.alt} />)}</span>,
  img: ({ src, alt }) => <SafeImage src={src} alt={alt} className="max-h-[320px] max-w-full rounded-panel border border-line" />,
};

/** Pinned explicitly so Streamdown's link safety confirmation cannot silently disable on a future upgrade. */
const markdownLinkSafety: LinkSafetyConfig = { enabled: true };

interface PartViewProps {
  part: ChatPart;
  ctx: ToolContext;
  botName: string;
  streaming: boolean;
  onApproval?: (view: ToolView, approved: boolean) => Promise<void>;
  awaitingApproval?: Conversation["awaitingApproval"];
}

/** Same fields with the same values. */
function sameFields(a: object, b: object): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * One part of an answer. While an answer streams only the part that is growing redraws: a finished
 * tool call is not formatted again for every chunk. The chat stream hands over a shallow copy of every
 * part on each chunk, so parts are compared field by field, against a copy taken when this last drew:
 * the stream also changes its newest part in place, which would make the previous props look current.
 * Handing React the same element as last time is what skips the redraw.
 */
function PartView(props: PartViewProps) {
  const last = useRef<{ part: ChatPart; props: PartViewProps; element: ReactElement } | null>(null);
  const was = last.current;
  if (
    was && sameFields(was.part, props.part) && sameFields(was.props.ctx, props.ctx) && was.props.botName === props.botName
    && was.props.streaming === props.streaming && was.props.onApproval === props.onApproval && was.props.awaitingApproval === props.awaitingApproval
  ) return was.element;
  const element = <PartContent {...props} />;
  last.current = { part: { ...props.part }, props, element };
  return element;
}

/**
 * An answer's text. While it streams, Streamdown parses it block by block and redraws only the block
 * that grows. A part that streamed here stays in that mode when it finishes: switching to `static`
 * would parse the whole document again at once (a visible freeze on a long answer) to draw the same
 * thing. Incomplete markdown is repaired only while streaming, as `static` does not repair it either.
 */
function MarkdownText({ text, streaming }: { text: string; streaming: boolean }) {
  const streamed = useRef(streaming);
  if (streaming) streamed.current = true;
  return (
    <div className="md">
      <Streamdown components={markdownComponents} mode={streamed.current ? "streaming" : "static"} isAnimating={streaming} parseIncompleteMarkdown={streaming} controls={false} lineNumbers={false} linkSafety={markdownLinkSafety}>
        {text}
      </Streamdown>
    </div>
  );
}

function PartContent({ part, ctx, botName, streaming, onApproval, awaitingApproval }: PartViewProps) {
  switch (part.type) {
    case "text":
      if (!part.text) return null;
      return <MarkdownText text={part.text} streaming={streaming} />;
    case "reasoning":
      return <Reasoning text={part.text} streaming={streaming || part.state === "streaming"} />;
    case "file":
      return <FileCard part={part} />;
    case "source-url": {
      const link = clickableUrl(part.url);
      if (!link) return null;
      return (
        <a href={link.href} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex max-w-full items-center gap-1.5 self-start truncate text-[13px]">
          <Icon.File size={14} />
          {part.title ?? link.href}
        </a>
      );
    }
    case "step-start":
      return null;
    case "data-webhook-run": {
      const runId = webhookRunId(part);
      if (!runId) return null;
      return (
        <Link to="/chats/$conversationId" params={{ conversationId: runId }} className="inline-flex items-center gap-1.5 self-start text-[13px]">
          <Icon.Webhooks size={14} />
          Open webhook run
        </Link>
      );
    }
    case "data-botyard-status":
    case "data-botyard-note":
    case "data-takeover": {
      const d = botyardDataPart(part);
      if (!d) return null;
      if (d.kind === "note")
        return (
          <p className="m-0 flex items-start gap-2 text-[13px] text-subtle">
            <Icon.Info size={15} className="mt-0.5 shrink-0" />
            {d.text}
          </p>
        );
      return <IncompleteMarker reason={d.reason} error={d.error} />;
    }
    default: {
      const view = toToolView(part);
      if (!view) return null; // data-* and future part types are not shown.
      if (!view.approval) return <ToolCall view={view} ctx={ctx} />;
      const deciding = view.state === "approval-requested" || view.state === "approval-responded";
      // The anchor stays for the call's whole life, so keyboard focus survives the card becoming the finished call.
      return (
        <ApprovalAnchor label={`Approval for ${view.title ?? view.name}`} resolved={!deciding}>
          {deciding ? (
            <ApprovalCard
              view={view}
              botName={botName}
              computerName={ctx.computerName}
              source={awaitingApproval?.source}
              expiresAt={awaitingApproval?.expiresAt}
              blockedReason={ctx.bot?.archived ? `Restore ${ctx.bot.name} to answer this.` : ctx.approvalsBlocked}
              onRespond={(ok) => (onApproval ? onApproval(view, ok) : Promise.reject(new Error("Approvals aren't available here.")))}
            />
          ) : (
            <ToolCall view={view} ctx={ctx} />
          )}
        </ApprovalAnchor>
      );
    }
  }
}

/**
 * An answer that stopped early. Older servers mark it with a `data-botyard-status`
 * part (which carries the reason); newer ones set `meta.incomplete`.
 */
function IncompleteMarker({ reason, error }: { reason: string; error?: string }) {
  return (
    <p className="m-0 flex items-center gap-2 text-[12px] text-subtle">
      <Icon.Alert size={14} className={reason === "aborted" ? "" : "text-danger"} />
      {reason === "aborted" ? "Stopped before finishing" : `Didn't finish${error ? `: ${error}` : ""}`}
    </p>
  );
}

/** The model's reasoning, collapsed. Nothing at all when there is no text: a disclosure must not open onto nothing. */
export function Reasoning({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, remember] = useDetailOpen(false);
  if (!text.trim()) return null;
  return (
    <details open={open} onToggle={(event) => {
      if (event.currentTarget.open !== open) remember(event.currentTarget.open);
    }} className="group rounded-panel text-[13px] text-subtle">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-control py-0.5 hover:text-ink [&::-webkit-details-marker]:hidden">
        <Icon.ChevronRight size={14} className="transition-transform group-open:rotate-90" />
        <Icon.Brain size={14} />
        {streaming ? "Thinking…" : "Reasoning"}
      </summary>
      <div className="mt-1.5 whitespace-pre-wrap border-l-2 border-line pl-3 leading-normal">{text}</div>
    </details>
  );
}

function FileCard({ part }: { part: Extract<ChatPart, { type: "file" }> }) {
  if (part.mediaType.startsWith("image/")) {
    return <SafeImage src={part.url} alt={part.filename ?? "Image"} className="max-h-[320px] max-w-full self-start rounded-panel border border-line" />;
  }
  // Carried in the message: offered as a download. Anywhere else: a link that names its host.
  const carried = part.url.startsWith("data:") || part.url.startsWith("blob:");
  const link = carried ? { href: part.url, host: "" } : clickableUrl(part.url);
  return (
    <div className="flex items-center gap-3 rounded-panel border border-line bg-surface px-3.5 py-3">
      <Icon.File size={20} className="shrink-0 text-subtle" />
      <div className="flex min-w-0 flex-1 flex-col">
        <strong className="truncate font-semibold">{part.filename ?? "File"}</strong>
        <span className="truncate font-mono text-[12px] text-subtle">
          {part.mediaType}
          {link?.host ? ` · on ${link.host}` : ""}
        </span>
      </div>
      {link && (
        <a href={link.href} target="_blank" rel="noopener noreferrer nofollow" download={part.filename} className="inline-flex h-9 items-center rounded-control border border-line px-3.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline">
          Open
        </a>
      )}
    </div>
  );
}
