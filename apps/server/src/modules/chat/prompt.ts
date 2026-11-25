import type { UIMessage } from "ai";
import type { Bot, Conversation, InstalledSkill, Message } from "@botyard/core";
import { messageText } from "./store.ts";

/** Roughly 4 characters per token: ~24k tokens of history, leaving room for the system prompt, tools and the answer. */
export const HISTORY_CHAR_BUDGET = 96_000;
/** Tool outputs in older turns are cut to this many characters. The newest turns keep theirs whole. */
const OLD_TOOL_OUTPUT_CHARS = 2_000;
const RECENT_UNTRIMMED = 6;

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
  now: number;
  /** The newest compaction checkpoint's summary, standing in for the messages it covers. */
  summary?: { text: string; messagesCovered: number };
}

export function systemPrompt(input: PromptInput): string {
  const { bot, conversation, members } = input;
  const lines: string[] = [];
  lines.push(`You are ${bot.name}, a bot in Botyard, a workspace where a person works with a team of AI bots.`);
  if (bot.role) lines.push(`Your role: ${bot.role}.`);
  if (bot.instructions.trim()) lines.push("", bot.instructions.trim());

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

  lines.push("", "## Tools");
  if (input.toolNames.length === 0) lines.push("You have no tools in this conversation. Answer from what you know.");
  if (input.computer) {
    lines.push(
      `- computer_exec, computer_write_file, computer_read_file: your own Linux computer (${input.computer.distro}, ${input.computer.memoryMiB} MiB${input.computer.network ? ", with network" : ", no network"}). Files persist between conversations. Long outputs are cut, so filter them (head, grep, tail).`,
    );
  }
  if (input.toolNames.includes("message_bot")) {
    lines.push(`- message_bot: send a message to another bot and get its reply. You may message: ${input.messageable.map((m) => `${m.name}${m.role ? ` (${m.role})` : ""}`).join(", ")}.`);
  }
  if (input.skills.length) {
    lines.push("- Skills: instructions for specific tasks. When one applies, call load_skill with its name before you start, then follow it. read_skill_file reads its other files.");
    for (const skill of input.skills) lines.push(`  - ${skill.name}: ${skill.description}`);
  }
  const mcp = input.toolNames.filter((name) => name.startsWith("mcp_"));
  if (mcp.length) lines.push(`- Tools from connected services: ${mcp.join(", ")}.`);
  if (input.approvalTools.length) {
    lines.push(
      `- These tools need the user's approval before they run: ${input.approvalTools.join(", ")}. ${input.unattended ? "No one can approve them in this run, so they will be denied; do without them." : "If a call is denied, do not retry it; say what you would have done and continue."}`,
    );
  }
  for (const note of input.notes) lines.push(`- Note: ${note}`);
  if (input.summary) {
    lines.push(
      "",
      "## Earlier in this conversation (summary written by Botyard)",
      `The ${input.summary.messagesCovered} earliest message${input.summary.messagesCovered === 1 ? " is" : "s are"} not shown; this summary stands in for ${input.summary.messagesCovered === 1 ? "it" : "them"}. Pinned messages and everything after the summary follow as usual.`,
      "",
      input.summary.text.trim(),
    );
  }
  lines.push("", `Current time: ${new Date(input.now).toISOString()}.`);
  return lines.join("\n");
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

/** Shortens tool outputs in all but the newest `keep` messages, in what the model sees only. */
export function shortenOldToolOutputs(messages: UIMessage[], keep: number, chars: number, pinned?: ReadonlySet<string>): UIMessage[] {
  return messages.map((message, index) =>
    index >= messages.length - keep || pinned?.has(message.id) ? message : { ...message, parts: (message.parts as Part[]).map((part) => cutOutput(part, chars)) as UIMessage["parts"] },
  );
}

/** Only parts the model should see, with streaming states settled. */
function ownParts(parts: Part[]): Part[] {
  return parts
    .filter((part) => !(typeof part.type === "string" && part.type.startsWith("data-")))
    .map((part) => ((part.type === "text" || part.type === "reasoning") && part.state === "streaming" ? { ...part, state: "done" } : part));
}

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
      const parts = ownParts(message.parts);
      if (parts.length) out.push({ id: message.id, role: "assistant", parts: parts as UIMessage["parts"] });
      continue;
    }
    if (message.role === "system") {
      const text = messageText(message);
      if (text) out.push({ id: message.id, role: "user", parts: [{ type: "text", text: `[Botyard] ${text}` }] });
      continue;
    }
    if (author.type === "bot") {
      const text = messageText(message);
      if (text) out.push({ id: message.id, role: "user", parts: [{ type: "text", text: `${names.get(author.botId) ?? "Another bot"}: ${text}` }] });
      continue;
    }
    const parts = message.parts.filter((part) => part.type === "text" || part.type === "file");
    if (parts.length) out.push({ id: message.id, role: "user", parts: parts as UIMessage["parts"] });
  }
  return out;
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
    const size = JSON.stringify(trimmed[start - 1]!.parts).length;
    if (total + size > budget && start < trimmed.length) break;
    total += size;
    start--;
  }
  const kept = trimmed.slice(start);
  if (start === 0) return kept;
  return [{ id: "history-note", role: "user", parts: [{ type: "text", text: `[Botyard] ${start} earlier message${start === 1 ? " was" : "s were"} left out to fit the context window.` }] }, ...kept];
}
