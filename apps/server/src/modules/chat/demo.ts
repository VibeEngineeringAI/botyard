/**
 * The built-in demo model: deterministic, key-less, and implemented against the
 * AI SDK's LanguageModelV4 interface, so everything downstream (tools,
 * approvals, streaming, persistence) runs exactly as with a real model.
 *
 * Cues it reacts to in the latest message:
 * - a `backticked command` or a line starting with "run ..."  -> calls computer_exec
 * - "ask <Bot> ..."                                           -> calls message_bot
 * - a Botyard note with a picked bot's reply (handoff.ts)      -> passes the reply on
 * - "use the <name> skill"                                    -> calls load_skill
 * - "hand off to @Bot" / "pass it to @Bot"                   -> ends its answer with "@Bot, over to you."
 * - a bot in setup (finish_setup offered): the setup notice    -> asks what it is for (offer_choices when offered)
 *   and the manager's next usable answer                      -> calls finish_setup with it
 * After a tool result it summarises the result. Otherwise it answers briefly in
 * the bot's voice and says it is the demo model.
 */
import type { CallOptions, LanguageModelV4, StreamPart } from "./router.ts";
import { CHOICES_TOOL, FINISH_SETUP_TOOL, setupNotice } from "./setup.ts";

export interface DemoContext {
  botName: string;
  role: string;
  /** Bots this bot knows about (conversation members and bots it may message). */
  bots: { id: string; name: string }[];
  skills: string[];
}

type GenerateResult = Awaited<ReturnType<LanguageModelV4["doGenerate"]>>;
type Prompt = CallOptions["prompt"];
type Plan = { kind: "text"; text: string } | { kind: "tool"; toolName: string; input: Record<string, unknown> };

const usageOf = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const VOICES: [RegExp, string[]][] = [
  [/research|analy|investigat/i, ["As your researcher, I'd start by pinning down the exact question and the sources worth checking.", "I'd want two independent sources before calling this settled."]],
  [/ops|operat|launch|schedul|project/i, ["From an ops angle, I'd list the blockers first and give each next step an owner.", "I'd put a date on this and track what it depends on."]],
  [/support|triage|customer/i, ["For triage, I'd capture who is affected, how badly, and what details are still missing.", "I'd turn this into a short issue summary with the impact up front."]],
  [/release|writ|notes|doc|copy/i, ["I'd write this up in plain words: what changed, what users can now do, and any step they need to take.", "I'd keep it short and lead with what matters to the reader."]],
  [/code|engineer|develop|dev\b|build/i, ["I'd reproduce it first, then make the smallest change that fixes it, with a test.", "I'd read the code path end to end before changing anything."]],
];

function voiceLine(role: string, seed: number): string {
  for (const [pattern, lines] of VOICES) if (pattern.test(role)) return lines[seed % lines.length]!;
  return role ? `As the team's ${role.toLowerCase()} bot, I'd break this into small, checkable steps.` : "I'd break this into small, checkable steps.";
}

/** Jobs a new bot offers to do, matched to its name and role like VOICES. */
const JOBS: [RegExp, string][] = [
  [/research|analy|investigat/i, "Research questions and cite sources"],
  [/ops|operat|launch|schedul|project/i, "Track tasks, blockers and owners"],
  [/support|triage|customer/i, "Triage support requests"],
  [/release|writ|notes|doc|copy/i, "Draft and edit writing"],
  [/code|engineer|develop|dev\b|build/i, "Help with code and bugs"],
];

/**
 * A bot in setup asks one question; any answer with some words in it is enough to
 * finish setup. Instructions come from the existing writer, or from the answer itself.
 */
function setupPlan(botName: string, role: string, message: string, tools: Set<string>): Plan {
  // Botyard's own notes (the creation notice, a failed hand-off) are never the manager's answer.
  const note = message.startsWith("[Botyard]");
  const notice = note && message.replace(/^\[Botyard\]\s*/, "") === setupNotice(botName);
  const answer = note ? "" : message.replace(/\s+/g, " ").trim();
  // "ok", "?", an attachment alone: nothing to set the bot up with, so it asks again.
  if ((answer.match(/\p{L}/gu) ?? []).length >= 3) {
    return { kind: "tool", toolName: FINISH_SETUP_TOOL, input: { purpose: clip(answer, 400), brief: message.trim().slice(0, 4000) } };
  }
  const guess = JOBS.find(([pattern]) => pattern.test(`${botName} ${role}`))?.[1];
  const options = [...new Set([...(guess ? [guess] : []), ...JOBS.map(([, job]) => job)])].slice(0, 4);
  const question = (guess ? `My best guess from my name is: ${guess.toLowerCase()}. ` : "") + `What should ${botName} do for you?`;
  if (tools.has(CHOICES_TOOL)) return { kind: "tool", toolName: CHOICES_TOOL, input: { question, options: options.map((label) => ({ label })) } };
  return { kind: "text", text: `${notice ? "Hi, I'm new here. " : note ? "" : "I need a few words to go on. "}${question} For example: ${options.slice(0, 2).join(", or ").toLowerCase()}.` };
}

function findToolCall(prompt: Prompt, toolCallId: string): { toolName: string; input: unknown } | undefined {
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.toolCallId === toolCallId) return { toolName: part.toolName, input: part.input };
    }
  }
  return undefined;
}

function summariseResult(toolName: string, input: unknown, output: { type: string; value?: unknown; reason?: string }): string {
  const args = (input ?? {}) as Record<string, unknown>;
  if (output.type === "execution-denied") {
    return `The \`${toolName}\` call was not approved${output.reason ? ` (${output.reason.replace(/\.$/, "")})` : ""}, so I did not run it. Tell me if you want me to try something else.`;
  }
  if (output.type === "error-text" || output.type === "error-json") {
    const message = typeof output.value === "string" ? output.value : JSON.stringify(output.value);
    return `The \`${toolName}\` tool failed: ${clip(message, 300)}`;
  }
  const value = (output.type === "json" ? output.value : output.type === "text" ? output.value : undefined) as Record<string, unknown> | string | undefined;
  if (toolName === "computer_exec" && value && typeof value === "object") {
    const stdout = String(value.stdout ?? "").trimEnd();
    const stderr = String(value.stderr ?? "").trimEnd();
    const lines = stdout.split("\n").slice(0, 20).join("\n");
    const status = value.timedOut ? "It timed out." : value.exitCode === 0 ? "It finished successfully." : `It exited with code ${String(value.exitCode)}.`;
    let text = `I ran \`${String(args.command ?? "")}\` on my computer. ${status}`;
    if (stdout) text += `\n\n\`\`\`\n${lines}\n\`\`\``;
    else text += " It printed nothing.";
    if (stderr) text += `\n\nIt also wrote to stderr: ${clip(stderr, 200)}`;
    return text;
  }
  if (["register_mcp_server", "install_marketplace_item", "library_send"].includes(toolName) && value && typeof value === "object" && typeof value.message === "string") {
    return value.message;
  }
  if (["create_skill", "create_routine", "create_webhook"].includes(toolName) && value && typeof value === "object") {
    const kind = toolName.slice("create_".length);
    return value.created ? `I created the ${value.name} ${kind}.` : `The ${value.name} ${kind} is already saved.`;
  }
  if (toolName === FINISH_SETUP_TOOL && value && typeof value === "object") {
    return `I'm set up now. ${String(value.purpose ?? "").trim()} That applies from your next message. This workspace is in demo mode, so my replies are canned.`;
  }
  if (toolName === "message_bot" && value && typeof value === "object") {
    return `${String(value.botName ?? args.bot)} replied: "${clip(String(value.reply ?? ""), 400)}"`;
  }
  if (toolName === "load_skill" && value && typeof value === "object") {
    const firstLine = String(value.instructions ?? "").split("\n").find((line) => line.trim() && !line.startsWith("---")) ?? "";
    return `I loaded the ${String(value.name)} skill. It starts: "${clip(firstLine.replace(/^#+\s*/, ""), 200)}". I'll follow it from here.`;
  }
  if (toolName === "computer_read_file" && value && typeof value === "object") {
    return `Here is \`${String(value.path)}\`:\n\n\`\`\`\n${String(value.content ?? "").split("\n").slice(0, 20).join("\n")}\n\`\`\``;
  }
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return `\`${toolName}\` returned: ${clip(raw ?? "nothing", 300)}`;
}

export class DemoModel implements LanguageModelV4 {
  readonly specificationVersion = "v4";
  readonly provider = "botyard-demo";
  readonly modelId = "demo";
  readonly supportedUrls: Record<string, RegExp[]> = {};
  private readonly context: DemoContext;
  private readonly delayMs: number;

  constructor(context: DemoContext, options: { delayMs: number }) {
    this.context = context;
    this.delayMs = options.delayMs;
  }

  plan(options: CallOptions): Plan {
    const prompt = options.prompt;
    const tools = new Set((options.tools ?? []).map((tool) => tool.name));
    const last = prompt[prompt.length - 1];
    const lastUser = [...prompt].reverse().find((m) => m.role === "user");
    // A person's message starts with its timestamp; one from another bot with "Name: ".
    const raw = lastUser ? textOf(lastUser.content) : "";
    const said = raw.replace(/^\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d UTC\]\s*/, "");
    const message = raw.replace(/^\[[^\]]*\]\s*/, "").replace(/^[A-Z][\w-]{0,39}:\s+/, "");
    const { botName, role, bots, skills } = this.context;
    const handoff = /\b(?:hand(?:\s+it)?\s+off|pass(?:\s+it)?)\s+to\s+@?([A-Za-z][\w-]*)/i.exec(message);
    const next = handoff && bots.find((bot) => bot.name.toLowerCase() === handoff[1]!.toLowerCase() && bot.name !== botName);
    const suffix = next ? `\n\n@${next.name}, over to you.` : "";

    if (last?.role === "tool") {
      const results = last.content.filter((part) => part.type === "tool-result");
      const text = results
        .map((part) => summariseResult(part.toolName, findToolCall(prompt, part.toolCallId)?.input, part.output as { type: string; value?: unknown; reason?: string }))
        .join("\n\n");
      return { kind: "text", text: (text || "Done.") + suffix };
    }

    const relayed = /^\[Botyard\] The person picked (.+?) for their message above, so Botyard passed it on\. .+? replied:\s*([\s\S]*)$/.exec(message);
    if (relayed) return { kind: "text", text: `${relayed[1]} replied: "${clip(relayed[2]!.trim(), 200)}"` };

    // Setup ends at the first finish_setup: a message steered into the same turn after it is an ordinary one.
    // Only a saved setup counts: after a denied or failed call the bot is still pending and may try again.
    const setupDone = prompt.some((m) => m.role === "tool" && m.content.some((part) =>
      part.type === "tool-result" && part.toolName === FINISH_SETUP_TOOL && (part.output as { type: string }).type === "json"));
    const inSetup = tools.has(FINISH_SETUP_TOOL) && !setupDone;
    // Botyard's notes go straight to setup, so a bot named "Ask Juno" does not act on its own creation notice.
    if (inSetup && said.startsWith("[Botyard]")) return setupPlan(botName, role, said, tools);

    const creation = /^(?:please\s+)?create (?:a |an )?(skill|routine|webhook) (?:called |named )?"([^"\n]+)"\s*:\s*(\S[\s\S]*)$/i.exec(message);
    if (creation) {
      const kind = creation[1]!.toLowerCase();
      const name = creation[2]!;
      const content = creation[3]!.trim();
      if (tools.has(`create_${kind}`)) {
        const input = kind === "skill" ? { name, description: `Use for ${name}.`, instructions: content } : { name, prompt: content };
        return { kind: "tool", toolName: `create_${kind}`, input };
      }
    }
    const command = /`([^`\n]+)`/.exec(message)?.[1] ?? /^\s*(?:please\s+)?run\s+(.+)$/im.exec(message)?.[1];
    if (command) {
      if (tools.has("computer_exec")) return { kind: "tool", toolName: "computer_exec", input: { command: command.trim() } };
      return { kind: "text", text: `I'd run \`${command.trim()}\`, but I don't have a computer for this turn. Turn on my computer in my settings and ask again.` };
    }

    const ask = /\bask\s+@?/i.exec(message);
    if (ask && tools.has("message_bot")) {
      const after = message.slice(ask.index + ask[0].length);
      // The longest name that starts here, so "ask Ops Lead" is not "ask Ops".
      // The longest name (or an id) that starts here, so "ask Ops Lead" is not "ask Ops".
      const startsWith = (word: string) => after.toLowerCase().startsWith(word.toLowerCase()) && !/[\w-]/.test(after[word.length] ?? "");
      const byName = [...bots].sort((a, b) => b.name.length - a.name.length).find((bot) => startsWith(bot.name));
      const byId = byName ? undefined : bots.find((bot) => startsWith(bot.id));
      const target = byName ?? byId;
      if (target) {
        const question = after.slice((byName ? target.name : target.id).length).replace(/^[\s,:]*(?:to\s+|whether\s+|if\s+|about\s+)?/i, "").trim() || "What do you think?";
        return { kind: "tool", toolName: "message_bot", input: { bot: target.name, message: question } };
      }
    }

    const skill = /\buse the ([\w .-]+?) skill\b/i.exec(message);
    if (skill && tools.has("load_skill")) return { kind: "tool", toolName: "load_skill", input: { name: skill[1]!.trim() } };

    // A person's answer keeps a leading "Word: ", which is part of what they said.
    if (inSetup) return setupPlan(botName, role, said, tools);

    const seed = hash(message + botName);
    // Quoting someone's @mention would summon that bot again in a group chat.
    const topic = clip(message.replace(/@(?=\w)/g, ""), 80);
    let text = topic ? `${botName} here. You said: "${topic}". ${voiceLine(role, seed)}` : `${botName} here. ${voiceLine(role, seed)}`;
    text += ` This workspace is in demo mode, so this is a canned reply.`;
    const hints: string[] = [];
    if (tools.has("computer_exec")) hints.push("put a shell command between backticks to use my computer");
    if (tools.has("message_bot") && bots.length) hints.push(`say "ask ${bots[0]!.name} ..." to message a teammate`);
    if (tools.has("load_skill") && skills.length) hints.push(`say "use the ${skills[0]} skill"`);
    if (hints.length) text += ` Meanwhile you can ${hints.join(", or ")}.`;

    return { kind: "text", text: text + suffix };
  }

  private parts(options: CallOptions): StreamPart[] {
    const plan = this.plan(options);
    const promptChars = JSON.stringify(options.prompt).length;
    if (plan.kind === "tool") {
      const id = `demo_call_${hash(JSON.stringify(plan.input) + promptChars).toString(36)}`;
      const json = JSON.stringify(plan.input);
      return [
        { type: "stream-start", warnings: [] },
        { type: "tool-input-start", id, toolName: plan.toolName },
        { type: "tool-input-delta", id, delta: json },
        { type: "tool-input-end", id },
        { type: "tool-call", toolCallId: id, toolName: plan.toolName, input: json },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: usageOf(Math.ceil(promptChars / 4), Math.ceil(json.length / 4)) },
      ];
    }
    const id = "demo_text";
    const words = plan.text.match(/\S+\s*|\s+/g) ?? [plan.text];
    const deltas: StreamPart[] = [];
    for (let i = 0; i < words.length; i += 3) deltas.push({ type: "text-delta", id, delta: words.slice(i, i + 3).join("") });
    return [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id },
      ...deltas,
      { type: "text-end", id },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usageOf(Math.ceil(promptChars / 4), Math.ceil(plan.text.length / 4)) },
    ];
  }

  async doStream(options: CallOptions) {
    const parts = this.parts(options);
    const delayMs = this.delayMs;
    const signal = options.abortSignal;
    let index = 0;
    const stream = new ReadableStream<StreamPart>({
      async pull(controller) {
        if (signal?.aborted) {
          controller.error(signal.reason);
          return;
        }
        if (index >= parts.length) {
          controller.close();
          return;
        }
        if (delayMs > 0 && index > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(parts[index++]!);
      },
    });
    return { stream };
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    const content: GenerateResult["content"] = [];
    let text = "";
    let finish: Extract<StreamPart, { type: "finish" }> | undefined;
    for (const part of this.parts(options)) {
      if (part.type === "text-delta") text += part.delta;
      else if (part.type === "tool-call") content.push(part);
      else if (part.type === "finish") finish = part;
    }
    if (text) content.unshift({ type: "text", text });
    return { content, finishReason: finish!.finishReason, usage: finish!.usage, warnings: [] };
  }
}
