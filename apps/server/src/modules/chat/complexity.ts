/**
 * How demanding a turn is. Pure: no I/O, no clock, no randomness. The engine
 * gathers the inputs (recent messages, the person's history document, an
 * optional judge score) and persists the results.
 *
 * Nothing produced here contains message text: signals are numbers, flags and
 * enums, and reasons come only from the `ComplexityReason` vocabulary.
 */
import {
  COMPLEXITY_ORDER,
  type ComplexityAssessment,
  type ComplexityReason,
  type ComplexitySettings,
  type ComplexitySignals,
  type ComplexityTier,
  type Message,
} from "@botyard/core";

/**
 * Score weights. The score is `BASE` plus the contributions below, clamped to
 * 0..1, then mapped to a tier by the policy's thresholds (defaults 0.35 and 0.7).
 *
 * Calibration with the default thresholds:
 * - a greeting or a one-line question scores about BASE (0.15): simple;
 * - one strong signal (code, a correction) lands in standard (0.35..0.7);
 * - a long multi-step task, or code plus several steps, reaches complex.
 * Length ramps linearly between LENGTH_FROM and LENGTH_TO characters so a
 * long request alone can add at most LENGTH.
 *
 * To tune: change a number here and run complexity.test.ts, whose table of
 * representative requests states the tier each should land in.
 */
export const WEIGHTS = {
  BASE: 0.15,
  LENGTH: 0.3,
  LENGTH_FROM: 60,
  LENGTH_TO: 1000,
  CODE: 0.3,
  ATTACHMENT: 0.1,
  MULTI_STEP: 0.4,
  /** Scaled by recent tool calls, saturating at TOOL_CALLS_SATURATE. */
  TOOL_CALLS: 0.15,
  TOOL_CALLS_SATURATE: 6,
  /** Scaled by recent failed tool calls, saturating at TOOL_FAILURES_SATURATE. */
  TOOL_FAILURES: 0.15,
  TOOL_FAILURES_SATURATE: 3,
  DISSATISFIED: 0.25,
  PREVIOUS_INCOMPLETE: 0.1,
  /**
   * History pull: (mean tier of recent conversations - HISTORY_CENTER) x HISTORY.
   * Tiers count as simple 0, standard 0.5, complex 1, so the pull ranges from
   * -0.07 to +0.13 with the defaults.
   */
  HISTORY: 0.2,
  HISTORY_CENTER: 0.35,
  /** Scaled by the share of recent turns that had to step up a tier. */
  ESCALATION: 0.1,
  /** A contribution at or above this is named in the reasons. */
  REASON_MIN: 0.05,
  /** Requests shorter than this with no other signal are called out as simple. */
  SHORT_CHARS: 60,
  /** Weight of the judge's score when it was asked (the rest is the heuristic's). */
  JUDGE: 0.5,
} as const;

const TIER_VALUE: Record<ComplexityTier, number> = { simple: 0, standard: 0.5, complex: 1 };

export const tierIndex = (tier: ComplexityTier) => COMPLEXITY_ORDER.indexOf(tier);
export const higherTier = (a: ComplexityTier, b: ComplexityTier) => (tierIndex(a) >= tierIndex(b) ? a : b);

// --- Signals ------------------------------------------------------------------

type Part = Record<string, unknown>;

const isToolPart = (part: Part) => typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool");

function text(message: Pick<Message, "parts">): string {
  return message.parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
}

const CODE_PATTERNS: RegExp[] = [
  /```/, // fenced code
  /^\s*at [\w$.<>]+ \(?[^\s()]+:\d+(:\d+)?\)?\s*$/m, // JS/Java stack frame
  /Traceback \(most recent call last\)/, // Python
  /^\s*File "[^"]+", line \d+/m,
  /\b\w+(Error|Exception): /, // TypeError: ..., NullPointerException: ...
  /^\s*(def|class|function|const|let|import|from|public|private|func|fn|SELECT|INSERT|UPDATE)\b.*[({:=]/m,
  /[;{}]\s*$(\n.*[;{}]\s*$){2,}/m, // several lines ending like code
  /^\s*[{[]\s*$[\s\S]*^\s*[}\]]\s*$/m, // a JSON block
  /^(\s*[\w-]+:\s+\S.*\n){3,}/m, // YAML-ish key: value lines
  /^\s*\|.*\|\s*$(\n^\s*\|.*\|\s*$){2,}/m, // a table
];

const MULTI_STEP_PATTERNS: RegExp[] = [
  /\b(first|start by)\b[\s\S]{3,}\b(then|after that|next|finally)\b/i,
  /\bstep[- ]by[- ]step\b/i,
  /\bthen\b[\s\S]{3,}\bthen\b/i, // "do A, then B, then C"
  /\b(and then|after that|once (that|it)'?s? (is )?done)\b/i,
  /\b(build|implement|set up|create|design|migrate|refactor|write)\b[\s\S]{0,200}\b(with|including|and)\b[\s\S]{0,200}\b(tests?|deploy\w*|docs|documentation|ci|auth\w*|database|api)\b/i,
];

const CORRECTION = /^(no\b|nope\b|wrong\b)|\b(that'?s (not|wrong|incorrect)|not what i (asked|meant|wanted)|(does|did)n'?t work|still (fails|failing|broken|wrong|doesn'?t)|try again|you (forgot|missed|ignored)|that is (not|wrong|incorrect)|incorrect|doesn'?t (compile|run|work))\b/i;

function numberedSteps(value: string): number {
  return (value.match(/^\s*(\d+[.)]|[-*•])\s+\S/gm) ?? []).length;
}

function words(value: string): Set<string> {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
}

function similar(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (x.size < 3 || y.size < 3) return a.trim().toLowerCase() === b.trim().toLowerCase() && a.trim().length > 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared) >= 0.8;
}

export function hasCode(value: string): boolean {
  return CODE_PATTERNS.some((pattern) => pattern.test(value));
}

export function isMultiStep(value: string): boolean {
  return numberedSteps(value) >= 3 || MULTI_STEP_PATTERNS.some((pattern) => pattern.test(value));
}

export interface ConversationHistoryEntry {
  conversationId: string;
  /** The tier the conversation was at after its latest turn. */
  tier: ComplexityTier;
  turns: number;
  /** Turns that stepped up a tier. */
  escalations: number;
  updatedAt: number;
}

/** The person-with-bot history document (`keys.complexityHistory`). Newest first, bounded. */
export interface ComplexityHistory {
  conversations: ConversationHistoryEntry[];
}

export const HISTORY_LIMIT = 20;

export interface SignalInput {
  /** The request being answered: the newest message from a person or another bot. */
  request: Pick<Message, "parts">;
  /** The conversation's latest messages before the request, oldest first. Only the last `recentTurns` are used. */
  recent: Pick<Message, "parts" | "role" | "meta" | "author">[];
  history?: ComplexityHistory;
  /** Left out of the history: the conversation being answered. */
  conversationId: string;
  settings: Pick<ComplexitySettings, "recentTurns" | "recentConversations">;
}

export function extractSignals(input: SignalInput): ComplexitySignals & { basedOn: { messages: number; conversations: number } } {
  const request = text(input.request);
  const recent = input.recent.slice(-input.settings.recentTurns);
  let recentToolCalls = 0;
  let recentToolFailures = 0;
  for (const message of recent) {
    for (const part of message.parts) {
      if (!isToolPart(part)) continue;
      recentToolCalls++;
      const output = part.output as { exitCode?: unknown; isError?: unknown; timedOut?: unknown } | undefined;
      if (part.state === "output-error" || (typeof output?.exitCode === "number" && output.exitCode !== 0) || output?.isError === true || output?.timedOut === true) recentToolFailures++;
    }
  }
  const earlierRequests = recent.filter((m) => m.role === "user").map(text).filter(Boolean);
  const retried = earlierRequests.some((earlier) => similar(earlier, request));
  const lastAnswer = [...recent].reverse().find((m) => m.role === "assistant");
  const previousIncomplete = Boolean(lastAnswer && (lastAnswer.meta?.incomplete || lastAnswer.parts.some((p) => p.type === "data-botyard-status")));

  const others = (input.history?.conversations ?? [])
    .filter((entry) => entry.conversationId !== input.conversationId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, input.settings.recentConversations);
  const turns = others.reduce((sum, entry) => sum + entry.turns, 0);
  const escalations = others.reduce((sum, entry) => sum + entry.escalations, 0);

  return {
    requestChars: request.length,
    hasCode: hasCode(request),
    hasAttachment: input.request.parts.some((part) => part.type === "file"),
    multiStep: isMultiStep(request),
    recentToolCalls,
    recentToolFailures,
    dissatisfaction: Boolean(lastAnswer) && (retried || CORRECTION.test(request)),
    previousIncomplete,
    recentConversationTiers: others.map((entry) => entry.tier),
    recentEscalationRate: turns ? Math.min(1, escalations / turns) : 0,
    basedOn: { messages: recent.length + 1, conversations: others.length },
  };
}

// --- Score ----------------------------------------------------------------------

export function scoreSignals(signals: ComplexitySignals): { score: number; reasons: ComplexityReason[] } {
  const w = WEIGHTS;
  const reasons: ComplexityReason[] = [];
  const add = (value: number, reason: ComplexityReason) => {
    if (value >= w.REASON_MIN) reasons.push(reason);
    return value;
  };
  let score = w.BASE;
  const lengthShare = Math.min(1, Math.max(0, (signals.requestChars - w.LENGTH_FROM) / (w.LENGTH_TO - w.LENGTH_FROM)));
  score += add(lengthShare * w.LENGTH, "long-request");
  if (signals.hasCode) score += add(w.CODE, "contains-code");
  if (signals.hasAttachment) score += add(w.ATTACHMENT, "has-attachment");
  if (signals.multiStep) score += add(w.MULTI_STEP, "multi-step-request");
  score += add((Math.min(signals.recentToolCalls, w.TOOL_CALLS_SATURATE) / w.TOOL_CALLS_SATURATE) * w.TOOL_CALLS, "heavy-tool-use");
  score += add((Math.min(signals.recentToolFailures, w.TOOL_FAILURES_SATURATE) / w.TOOL_FAILURES_SATURATE) * w.TOOL_FAILURES, "tool-failures");
  if (signals.dissatisfaction) score += add(w.DISSATISFIED, "user-dissatisfied");
  if (signals.previousIncomplete) score += add(w.PREVIOUS_INCOMPLETE, "previous-answer-incomplete");
  if (signals.recentConversationTiers.length) {
    const mean = signals.recentConversationTiers.reduce((sum, tier) => sum + TIER_VALUE[tier], 0) / signals.recentConversationTiers.length;
    const pull = (mean - w.HISTORY_CENTER) * w.HISTORY + signals.recentEscalationRate * w.ESCALATION;
    if (pull >= w.REASON_MIN / 2) reasons.push("history-suggests-harder");
    if (pull <= -w.REASON_MIN / 2) reasons.push("history-suggests-easier");
    score += pull;
  }
  if (reasons.length === 0 && signals.requestChars < w.SHORT_CHARS) reasons.push("short-simple-request");
  return { score: round(clamp(score)), reasons };
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const round = (value: number) => Math.round(value * 1000) / 1000;

export function tierFor(score: number, thresholds: ComplexitySettings["thresholds"]): ComplexityTier {
  if (score >= thresholds.complex) return "complex";
  if (score >= thresholds.standard) return "standard";
  return "simple";
}

/** Whether the judge should be asked for this heuristic score. */
export function wantsJudge(score: number, settings: Pick<ComplexitySettings, "judge" | "uncertainBand" | "thresholds">): boolean {
  if (settings.judge === "always") return true;
  if (settings.judge === "off") return false;
  return [settings.thresholds.standard, settings.thresholds.complex].some((t) => Math.abs(score - t) <= settings.uncertainBand);
}

/**
 * Reads the judge's answer. The contract is a bare number from 0 to 1; anything
 * else (words, ranges, several numbers, out of range) is garbage and ignored.
 */
export function parseJudge(answer: string): number | undefined {
  const match = /^\s*(0(?:\.\d+)?|1(?:\.0+)?|\.\d+)\s*$/.exec(answer);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

export const JUDGE_SYSTEM =
  "You rate how demanding a request to an AI assistant is, from 0 (a greeting or a trivial fact) to 1 (a long, multi-step technical task). " +
  "Reply with one number between 0 and 1 and nothing else.";

// --- Stability and the final assessment -------------------------------------------

export type ComplexityState = { tier: ComplexityTier; lowerStreak: number };

/** Stepping up is immediate; stepping down needs `stepDownAfter` lower assessments in a row. */
export function stabilize(raw: ComplexityTier, state: ComplexityState | undefined, stepDownAfter: number): { tier: ComplexityTier; state: ComplexityState; held: boolean } {
  if (!state) return { tier: raw, state: { tier: raw, lowerStreak: 0 }, held: false };
  if (tierIndex(raw) >= tierIndex(state.tier)) return { tier: raw, state: { tier: raw, lowerStreak: 0 }, held: false };
  const streak = state.lowerStreak + 1;
  if (streak >= stepDownAfter) return { tier: raw, state: { tier: raw, lowerStreak: 0 }, held: false };
  return { tier: state.tier, state: { tier: state.tier, lowerStreak: streak }, held: true };
}

export interface AssessInput {
  signals: ComplexitySignals & { basedOn: { messages: number; conversations: number } };
  settings: ComplexitySettings;
  state?: ComplexityState;
  /** Conversation pin first, then bot pin. */
  pinned?: ComplexityTier;
  /** 0..1 from the judge, when it was asked and answered sensibly. */
  judgeScore?: number;
}

/** The assessment for a turn, and the conversation state to store afterwards (undefined: leave it unchanged). */
export function assess(input: AssessInput): { assessment: ComplexityAssessment; state?: ComplexityState } {
  const { signals: withBasis, settings } = input;
  const { basedOn, ...signals } = withBasis;
  const heuristic = scoreSignals(signals);
  const previousTier = input.state?.tier;
  const base = { basedOn, ...(previousTier ? { previousTier } : {}) };
  if (input.pinned) {
    const rawTier = tierFor(heuristic.score, settings.thresholds);
    return { assessment: { score: heuristic.score, tier: input.pinned, rawTier, method: "pinned", reasons: ["pinned-by-admin"], signals, ...base } };
  }
  if (!settings.enabled) {
    return { assessment: { score: heuristic.score, tier: "standard", rawTier: "standard", method: "disabled", reasons: ["complexity-disabled"], signals, ...base } };
  }
  let score = heuristic.score;
  const reasons = [...heuristic.reasons];
  let method: ComplexityAssessment["method"] = "heuristic";
  if (input.judgeScore !== undefined) {
    method = "judge";
    signals.judgeScore = input.judgeScore;
    score = round(clamp((1 - WEIGHTS.JUDGE) * heuristic.score + WEIGHTS.JUDGE * input.judgeScore));
    if (score > heuristic.score + 0.02) reasons.push("judge-raised");
    if (score < heuristic.score - 0.02) reasons.push("judge-lowered");
  }
  const rawTier = tierFor(score, settings.thresholds);
  const stable = stabilize(rawTier, input.state, settings.stepDownAfter);
  if (stable.held) reasons.push("held-by-step-down-rule");
  return { assessment: { score, tier: stable.tier, rawTier, method, reasons, signals, ...base }, state: stable.state };
}

/** Adds the end of a turn to the person's history document (pure; the caller writes it with a version condition). */
export function recordTurn(
  history: ComplexityHistory | null,
  turn: { conversationId: string; tier: ComplexityTier; escalated: boolean; at: number },
): ComplexityHistory {
  const entries = history?.conversations ?? [];
  const existing = entries.find((entry) => entry.conversationId === turn.conversationId);
  const updated: ConversationHistoryEntry = {
    conversationId: turn.conversationId,
    tier: existing && existing.updatedAt > turn.at ? existing.tier : turn.tier,
    turns: (existing?.turns ?? 0) + 1,
    escalations: (existing?.escalations ?? 0) + (turn.escalated ? 1 : 0),
    updatedAt: Math.max(existing?.updatedAt ?? turn.at, turn.at),
  };
  const rest = entries.filter((entry) => entry.conversationId !== turn.conversationId);
  return { conversations: [updated, ...rest].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, HISTORY_LIMIT) };
}
