import type { Experimental_DownloadFunction, UIMessage } from "ai";
import type { Bot, Conversation, InstalledSkill, Message } from "@botyard/core";
import { messageText } from "./store.ts";
import { promptJson } from "./attachmentCost.ts";

/** Roughly 4 characters per token: ~24k tokens of history, leaving room for the system prompt, tools and the answer. */
export const HISTORY_CHAR_BUDGET = 96_000;
/** Tool outputs in older turns are cut to this many characters. The newest turns keep theirs whole. */
const OLD_TOOL_OUTPUT_CHARS = 2_000;
const RECENT_UNTRIMMED = 6;

/**
 * Everything here is written so that a conversation's prompt only ever grows
 * at the end. Model providers cache a prompt by its exact beginning, so one
 * changed character near the top makes them read (and bill) the whole
 * conversation again. Hence: no clock in the system prompt (each message
 * carries its own time instead), the compaction summary as the first message
 * rather than inside the system prompt, and old tool output shortened only at
 * a checkpoint, never on a window that slides with every turn.
 */
export interface PromptInput {
  bot: Bot;
  conversation: Conversation;
  /** Every bot in the conversation, including this one. */
  members: Bot[];
  /** Bots this bot may message with message_bot. */
  messageable: Bot[];
  skills: InstalledSkill[];
  toolNames: string[];
  approvalTools: string[];
  notes: string[];
  unattended: boolean;
  computer: Bot["computer"] | null;
  /**
   * Set while the bot is still in setup. `guided`: the person talking may manage
   * the bot, so it asks what it is for. Otherwise it only knows it is unfinished.
   */
  firstRun?: "guided" | "waiting";
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Thu 2026-11-26 02:40 UTC": to the minute, from the message's own stored time, so it never changes. */
export function timeStamp(ms: number): string {
  const date = new Date(ms);
  return `${WEEKDAYS[date.getUTCDay()]} ${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC`;
}

/** What a bot runs on until it knows what it is for. It sees only its name and role. */
function firstRunInstructions(bot: Bot, mode: NonNullable<PromptInput["firstRun"]>): string[] {
  if (mode === "waiting") {
    return [
      "## You are not set up yet",
      "The person who created you has not told you what you are for. Until they do, help with what you are asked as well as you can, guided by your name. If it matters, say that you are still being set up.",
    ];
  }
  return [
    "## Getting set up",
    `The user has just created you and named you "${bot.name}"${bot.role ? ` (${bot.role})` : ""}. That is all you know about what they want. Find out, briefly:`,
    "- Start from your best guess. Work out the most likely job from your name, and say in one line what you assume you are for.",
    "- Then ask what you still need to do that job well: one question at a time, three at most. Useful things to learn: what exactly to work on, for whom, how often, which sources or tools to use, and how they like answers (length, tone, format).",
    "- Whenever the answers can be listed, ask with offer_choices and give two to five short options, your best guess first. The user can pick one or type their own answer.",
    "- If the user asks for something straight away, do it under your best guess first. Ask afterwards, or not at all if their request already told you enough.",
    "- As soon as you know enough, or the user wants to get going, call finish_setup with what you learned. Do not wait to be asked, and do not announce it first. Afterwards, tell the user in a sentence or two what you are now set up to do.",
    "Never tell the user to write or edit instructions or a system prompt: there is no such screen. They set you up by talking to you.",
  ];
}

/**
 * Commands run as an ordinary user, and a package manager run that way fails with an
 * error that does not say why. The distro images give that user sudo without a password.
 */
function installHint(computer: Bot["computer"]): string {
  if (computer.distro === "none") return "";
  const install = computer.distro === "debian"
    ? "`sudo apt-get install -y <package>`"
    : "`sudo apk add <package>`; if apk does not know a package, `sudo /etc/kw-apk-enable` adds Alpine's community repository, which has most larger programs";
  return ` Commands run as the user \`user\`, who has sudo without a password. To install software: ${install}.`;
}

export function systemPrompt(input: PromptInput): string {
  const { bot, conversation, members } = input;
  const lines: string[] = [];
  lines.push(`You are ${bot.name}, a bot in Botyard, a workspace where a person works with a team of AI bots.`);
  if (bot.role) lines.push(`Your role: ${bot.role}.`);
  if (input.firstRun) lines.push("", ...firstRunInstructions(bot, input.firstRun));
  else if (bot.instructions.trim()) lines.push("", bot.instructions.trim());

  lines.push("", "## This conversation");
  const others = members.filter((member) => member.id !== bot.id);
  switch (conversation.kind) {
    case "direct":
      lines.push("A direct chat between you and the user.");
      break;
    case "group":
      lines.push(
        `A group chat with the user and these bots: ${members.map((m) => `${m.name}${m.role ? ` (${m.role})` : ""}`).join(", ")}.`,
        'Messages from other bots are shown as "Name: text". Answer only for yourself, and keep it short so others can follow.',
        "To hand work to another bot here, mention it as @Name in your answer; it will answer after you. Do not mention a bot unless you want it to reply.",
      );
      break;
    case "bot-dm":
      lines.push(`A private conversation with ${others.map((m) => m.name).join(", ") || "another bot"}. Their messages are shown as "Name: text". Reply directly to what they asked.`);
      break;
    case "run":
      lines.push("An unattended run started by a routine or webhook.");
      break;
  }
  if (input.unattended) lines.push("Nobody is watching this run live. Do the task with the tools you have, then reply with the result. Do not ask questions.");

  lines.push(
    "Each message from the user or from Botyard starts with the time it was sent, in square brackets; the newest one is the current time. Do not put such stamps in your answers.",
  );

  lines.push("", "## Tools");
  if (input.toolNames.length === 0) lines.push("You have no tools in this conversation. Answer from what you know.");
  if (input.computer) {
    lines.push(
      `- computer_exec, computer_write_file, computer_read_file: your own Linux computer (${input.computer.distro}, ${input.computer.memoryMiB} MiB${input.computer.network ? ", with network" : ", no network"}). Files persist between conversations. Long outputs are cut, so filter them (head, grep, tail).${installHint(input.computer)}`,
      "- computer_update: restart your computer onto the newest base image when you are asked to update it. Files are kept; running programs stop.",
    );
  }
  if (input.toolNames.includes("message_bot")) {
    lines.push(`- message_bot: send a message to another bot and get its reply. You may message: ${input.messageable.map((m) => `${m.name}${m.role ? ` (${m.role})` : ""}`).join(", ")}.`);
    if (conversation.kind === "direct") {
      lines.push(
        "  An @Name from the user asks you to bring that bot in. If a [Botyard] note after their message shows it was already asked, use its reply (or say why there is none) and do not ask again. Otherwise ask it with message_bot (it cannot see this chat) and report its answer. A mention that only refers to a bot, such as a quote, is not a request.",
      );
    }
  }
  if (input.skills.length) {
    lines.push("- Skills: instructions for specific tasks. When one applies, call load_skill with its item ID before you start, then follow it. read_skill_file reads its other files.");
    for (const skill of input.skills) lines.push(`  - ${skill.name}: ${skill.description} (item ID: ${skill.itemId})`);
  }
  if (input.toolNames.includes("offer_choices")) {
    lines.push(
      "- offer_choices: ask the user one question with two to five short answers they can pick with a click. Use it when a question has a few likely answers; ask in plain text when it is open-ended. It ends your turn, so say anything else first. The user's pick, or whatever they type instead, arrives as their next message.",
    );
  }
  if (input.toolNames.includes("computer_show_image")) {
    lines.push("- computer_show_image: save a screenshot or a single plot frame as a static, non-interlaced PNG on your computer, then give its path and alt text to show it in this chat.");
  }
  if (input.toolNames.includes("show_html")) {
    lines.push("- show_html: show a chart, table, diagram or mockup as a page in the chat. Static HTML, CSS and inline SVG only: scripts and network requests do not work in it.");
  }
  const mcp = input.toolNames.filter((name) => name.startsWith("mcp_"));
  if (mcp.length) lines.push(`- Tools from connected services: ${mcp.join(", ")}.`);
  if (input.approvalTools.length) {
    lines.push(
      `- These tools need the user's approval before they run: ${input.approvalTools.join(", ")}. ${input.unattended ? "No one can approve them in this run, so they will be denied; do without them." : "If a call is denied, do not retry it; say what you would have done and continue."}`,
    );
  }
  for (const note of input.notes) lines.push(`- Note: ${note}`);
  return lines.join("\n");
}

/**
 * A compaction checkpoint as the first message of the conversation. It stays
 * byte-identical until the next checkpoint, and the system prompt before it
 * stays identical across checkpoints.
 */
export function summaryMessage(checkpoint: { id: string; summary: string; messagesCovered: number }): UIMessage {
  const n = checkpoint.messagesCovered;
  const text = [
    `[Botyard] Summary of the start of this conversation. The ${n} earliest message${n === 1 ? " is" : "s are"} not shown; this summary, written by Botyard, stands in for ${n === 1 ? "it" : "them"}. Pinned messages and everything after the summary follow as usual.`,
    "",
    checkpoint.summary.trim(),
  ].join("\n");
  return { id: `checkpoint-${checkpoint.id}`, role: "user", parts: [{ type: "text", text }] };
}

type Part = Record<string, unknown>;

function isToolPart(part: Part): boolean {
  return typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool");
}

function cutOutput(part: Part, limit = OLD_TOOL_OUTPUT_CHARS): Part {
  if (!isToolPart(part) || part.state !== "output-available") return part;
  const json = JSON.stringify(part.output ?? null);
  if (json.length <= limit) return part;
  return { ...part, output: { note: "Output shortened for the context window.", preview: json.slice(0, limit) } };
}

/**
 * Shortens the tool outputs of the messages in `settled`, in what the model
 * sees only. `settled` holds the messages a checkpoint kept: they were already
 * old when it was written. Which messages are in it changes only when a new
 * checkpoint is written, so between checkpoints nothing sent earlier changes.
 */
export function shortenSettledToolOutputs(messages: UIMessage[], settled: ReadonlySet<string>, chars: number, pinned?: ReadonlySet<string>): UIMessage[] {
  return messages.map((message) =>
    !settled.has(message.id) || pinned?.has(message.id) ? message : { ...message, parts: (message.parts as Part[]).map((part) => cutOutput(part, chars)) as UIMessage["parts"] },
  );
}

/** Only parts the model should see, with streaming states settled. */
function ownParts(parts: Part[]): Part[] {
  return parts
    .filter((part) => !(typeof part.type === "string" && part.type.startsWith("data-")))
    .map((part) => ((part.type === "text" || part.type === "reasoning") && part.state === "streaming" ? { ...part, state: "done" } : part));
}

/**
 * An attached text file (code, notes, CSV) as a text part the model reads. Most
 * providers take only images and PDFs as files, and every model reads text.
 * Anything that is not an inline text file is passed on unchanged.
 */
export function textFileAsText(part: Part): Part {
  if (part.type !== "file" || typeof part.url !== "string" || typeof part.mediaType !== "string" || !part.mediaType.startsWith("text/")) return part;
  const match = /^data:[^,]*?(;base64)?,(.*)$/s.exec(part.url);
  if (!match) return part;
  let content: string;
  try {
    content = match[1] ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(match[2]!, "base64")) : decodeURIComponent(match[2]!);
  } catch {
    return { type: "text", text: `[Attached file ${JSON.stringify(part.filename ?? "file")} could not be read as text.]` };
  }
  const name = typeof part.filename === "string" && part.filename ? part.filename : "file";
  return { type: "text", text: `<attached_file name=${JSON.stringify(name)}>\n${content}\n</attached_file>` };
}

/**
 * Whether an inline (`data:`) file carries bytes the AI SDK can decode. Text files are read here
 * (see `textFileAsText`) and may use either form; anything else must be base64.
 */
export function readableInlineFile(part: { mediaType?: unknown; url?: unknown }): boolean {
  if (typeof part.url !== "string") return false;
  if (typeof part.mediaType === "string" && part.mediaType.startsWith("text/")) return /^data:[^,]*,/.test(part.url);
  const comma = part.url.indexOf(",");
  if (comma < 0 || !part.url.slice(0, comma).endsWith(";base64")) return false;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(part.url.slice(comma + 1));
}

/**
 * A file part that points somewhere instead of carrying its bytes (stored before links were refused,
 * or written by a tool) becomes a note naming the link. Otherwise the AI SDK would download it from
 * the server's network on every turn, and one link that fails would break the conversation.
 */
export function linkedFileAsNote(part: Part): Part {
  if (part.type !== "file" && part.type !== "reasoning-file") return part;
  // Without a URL a file is a provider's own reference, which nothing downloads.
  if (part.url === undefined) return part;
  if (typeof part.url === "string" && part.url.startsWith("data:")) {
    if (readableInlineFile(part)) return part;
    // Bytes the model's SDK cannot decode would fail every later turn of the conversation.
    return { type: "text", text: `[Attached file ${JSON.stringify(typeof part.filename === "string" && part.filename ? part.filename : "file")} could not be read.]` };
  }
  const url = typeof part.url === "string" ? part.url : "";
  const name = typeof part.filename === "string" && part.filename ? `${JSON.stringify(part.filename)} ` : "";
  const shown = url.length > 300 ? `${url.slice(0, 300)}…` : url;
  return { type: "text", text: `[Attached file ${name}was a link, which Botyard does not open${shown ? `: ${shown}` : ""}]` };
}

/**
 * The AI SDK's `experimental_download` for every model call: nothing is fetched. Prompts carry
 * files inline (`linkedFileAsNote` turns links into text first), so this only stops what slipped past.
 */
export const refuseDownloads: Experimental_DownloadFunction = async (downloads) => {
  if (downloads.length) throw new Error("Botyard does not download files from links for a model. Attach the file itself.");
  return [];
};

/**
 * The conversation as `bot` sees it: its own answers as assistant turns (with
 * their tool calls), the user's messages as user turns, and other bots'
 * messages as user turns prefixed with the bot's name.
 */
export function transcriptFor(bot: Bot, messages: Message[], names: Map<string, string>): UIMessage[] {
  const out: UIMessage[] = [];
  for (const message of messages) {
    const author = message.author;
    if (author.type === "bot" && author.botId === bot.id && message.role === "assistant") {
      const parts = ownParts(message.parts).map(linkedFileAsNote);
      if (parts.length) out.push({ id: message.id, role: "assistant", parts: parts as UIMessage["parts"] });
      continue;
    }
    const stamp = `[${timeStamp(message.createdAt)}]`;
    if (message.role === "system") {
      const text = messageText(message);
      if (text) out.push({ id: message.id, role: "user", parts: [{ type: "text", text: `${stamp} [Botyard] ${text}` }] });
      continue;
    }
    if (author.type === "bot") {
      const text = messageText(message);
      if (text) out.push({ id: message.id, role: "user", parts: [{ type: "text", text: `${names.get(author.botId) ?? "Another bot"}: ${text}` }] });
      continue;
    }
    const parts = message.parts.filter((part) => part.type === "text" || part.type === "file").map(linkedFileAsNote).map(textFileAsText);
    if (parts.length) out.push({ id: message.id, role: "user", parts: [{ type: "text", text: stamp }, ...parts] as UIMessage["parts"] });
  }
  return out;
}

/**
 * A message's share of the history budget: its JSON length, with inline images
 * and PDFs counted for what the model reads rather than their base64. Otherwise
 * a photo would fill the budget and be dropped on the very next turn.
 */
function historySize(parts: Part[]): number {
  return promptJson(parts).length;
}

/**
 * Keeps the newest turns that fit in HISTORY_CHAR_BUDGET. Whole messages are
 * dropped from the oldest end (a tool call and its result live in the same
 * assistant message, so they are never split), and tool outputs older than the
 * last few messages are shortened first. A note tells the model what was left out.
 */
export function fitHistory(messages: UIMessage[], budget = HISTORY_CHAR_BUDGET): UIMessage[] {
  const trimmed = messages.map((message, index) =>
    index >= messages.length - RECENT_UNTRIMMED ? message : { ...message, parts: (message.parts as Part[]).map((part) => cutOutput(part)) as UIMessage["parts"] },
  );
  let total = 0;
  let start = trimmed.length;
  while (start > 0) {
    const size = historySize(trimmed[start - 1]!.parts as Part[]);
    if (total + size > budget && start < trimmed.length) break;
    total += size;
    start--;
  }
  const kept = trimmed.slice(start);
  if (start === 0) return kept;
  return [{ id: "history-note", role: "user", parts: [{ type: "text", text: `[Botyard] ${start} earlier message${start === 1 ? " was" : "s were"} left out to fit the context window.` }] }, ...kept];
}
