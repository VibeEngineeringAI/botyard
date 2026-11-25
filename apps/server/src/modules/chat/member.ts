/**
 * What a member may see. Members must never learn which provider or model
 * answered, how a turn was routed, or a provider's raw error. Admins and
 * internal paths get the full shapes; everything a member receives from this
 * module goes through these functions.
 */
import type { UIMessageChunk } from "ai";
import { forMemberMessage, forMemberStreamMetadata, type Conversation, type Message, type Viewer } from "@botyard/core";
import { memberErrorSentence } from "./router.ts";

type Part = Record<string, unknown>;

export const isMemberViewer = (viewer: Viewer | undefined) => viewer?.role === "member";

/** A conversation without its routing state (pins and per-conversation or per-bot tiers). */
export function memberConversation(conversation: Conversation): Omit<Conversation, "pinnedTier" | "complexity" | "complexityByBot"> {
  const { pinnedTier: _pinned, complexity: _complexity, complexityByBot: _byBot, ...rest } = conversation;
  return rest;
}

/** Sentences the engine writes when a model fails; they may name a provider or model. */
const MODEL_ERROR = /No model could answer|model provider|The provider (rejected|could not|closed|has no)|built-in demo provider|The model stopped with an error|did not start answering within/i;

const isProviderKey = (key: string) => /providermetadata$/i.test(key);

function withoutProviderKeys<T extends Record<string, unknown>>(value: T): T {
  if (!Object.keys(value).some(isProviderKey)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !isProviderKey(key))) as T;
}

/** Replaces error text that could name a provider or model with a plain sentence. */
export function safeErrorText(text: string, names: readonly string[] = []): string {
  if (MODEL_ERROR.test(text) || names.some((name) => text.includes(name))) return memberErrorSentence(undefined);
  return text;
}

function memberPart(part: Part): Part {
  let out = withoutProviderKeys(part);
  if (out.type === "data-botyard-status" && out.data && typeof out.data === "object") {
    const data = out.data as { error?: unknown; category?: unknown };
    if (data.error !== undefined) {
      const { category, ...rest } = data;
      out = { ...out, data: { ...rest, error: memberErrorSentence(typeof category === "string" ? category : undefined) } };
    }
  }
  if (typeof out.errorText === "string") out = { ...out, errorText: safeErrorText(out.errorText) };
  return out;
}

/** A stored message as a member reads it. */
export function memberMessage(message: Message): Message {
  const safe = forMemberMessage(message);
  return { ...safe, parts: safe.parts.map(memberPart) };
}

/**
 * One chunk of the UI message stream for a member, or null to drop it.
 * `names` are provider ids and names, model slugs and profile ids this turn
 * could use; error text containing any of them is replaced.
 */
export function memberChunk(chunk: UIMessageChunk, names: readonly string[]): UIMessageChunk | null {
  const raw = chunk as unknown as Part;
  if (raw.type === "custom") return null; // provider-specific extensions
  let out = withoutProviderKeys(raw);
  if (out.messageMetadata && typeof out.messageMetadata === "object") {
    out = { ...out, messageMetadata: forMemberStreamMetadata(out.messageMetadata as Record<string, unknown>) };
  }
  if (typeof out.errorText === "string") out = { ...out, errorText: safeErrorText(out.errorText, names) };
  if (typeof out.type === "string" && out.type.startsWith("data-botyard-")) out = memberPart(out);
  return out as unknown as UIMessageChunk;
}
