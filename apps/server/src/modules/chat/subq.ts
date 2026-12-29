import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { Experimental_DecisionModel } from "ai";
import { z } from "zod";
import { readCapped } from "../../lib/fetch.ts";
import type { CallOptions, LanguageModelV4, StreamPart } from "./router.ts";

interface Connection {
  baseURL: string;
  apiKey: string;
  headers: Record<string, string>;
  fetch?: typeof fetch;
}

// The compatible SDK treats reasoning as visible text. Savant returns one opaque
// encrypted value per assistant message. Keep it in the same metadata channel
// as other sealed reasoning, scoped to the provider that issued it.
function replay(options: CallOptions, providerId: string): CallOptions {
  return {
    ...options,
    prompt: options.prompt.map(message => message.role !== "assistant" ? message : {
      ...message,
      content: message.content.map(part => {
        if (part.type !== "reasoning") return part;
        const data = part.providerOptions?.subq;
        const text = data?.providerId === providerId && typeof data.encrypted === "string" ? data.encrypted : "";
        return { ...part, text };
      }),
    }),
  };
}

export function savantModel(connection: Connection, providerId: string, modelId: string): LanguageModelV4 {
  const chat = createOpenAICompatible({
    ...connection, name: "subq", includeUsage: true, supportsStructuredOutputs: true,
    transformRequestBody(body) {
      for (const message of body.messages) {
        if (message.role === "assistant" && message.reasoning_content) {
          message.reasoning = message.reasoning_content;
          delete message.reasoning_content;
        }
      }
      return body;
    },
  }).chatModel(modelId);
  const metadata = (encrypted: string) => ({ subq: { providerId, encrypted } });
  return {
    specificationVersion: "v4", provider: chat.provider, modelId, supportedUrls: chat.supportedUrls,
    async doGenerate(options) {
      const result = await chat.doGenerate(replay(options, providerId));
      return {
        ...result,
        content: result.content.map(part => part.type === "reasoning"
          ? { ...part, text: "", providerMetadata: metadata(part.text) }
          : part),
      };
    },
    async doStream(options) {
      const result = await chat.doStream(replay(options, providerId));
      let encrypted = "";
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            if (part.type === "reasoning-delta") {
              encrypted += part.delta;
            } else if (part.type === "reasoning-end") {
              controller.enqueue({ ...part, providerMetadata: metadata(encrypted) });
              encrypted = "";
            } else {
              controller.enqueue(part);
            }
          },
        })),
      };
    },
  };
}

const snapResult = z.object({
  answers: z.record(z.string(), z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) })),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.literal(0) }),
});

/** Botyard's conversation reviewer asks boolean questions about a single JSON state. */
export function snapModel(connection: Connection, modelId: string): Experimental_DecisionModel {
  return {
    specificationVersion: "v4", provider: "subq", modelId, supportedQuestionTypes: ["boolean"],
    async doDecide({ state, questions, abortSignal }) {
      const input = state[0];
      if (state.length !== 1 || !input || input.type === "file") throw new Error("Snap needs one text or JSON input.");
      const entries = Object.entries(questions).map(([id, question]) => {
        if (question.type !== "boolean") throw new Error("Snap review requires yes/no questions.");
        return [id, { ...question, type: "noul" }];
      });
      const headers = new Headers(connection.headers);
      headers.set("Authorization", "Bearer " + connection.apiKey);
      headers.set("Content-Type", "application/json");
      const response = await (connection.fetch ?? fetch)(connection.baseURL.replace(/\/+$/, "") + "/systemone", {
        method: "POST", redirect: "error", headers, signal: abortSignal,
        body: JSON.stringify({
          model: modelId, store: false, state: input.type === "json" ? input.value : input.text,
          questions: Object.fromEntries(entries),
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`SubQ review failed with HTTP ${response.status}.`);
      }
      const result = snapResult.parse(JSON.parse(await readCapped(response, 1024 * 1024, abortSignal)));
      const answers = Object.fromEntries(Object.keys(questions).map(id => {
        const answer = result.answers[id];
        if (!answer) throw new Error("SubQ omitted a review answer.");
        return [id, { type: "boolean" as const, probability: answer.noul }];
      }));
      return { answers, usage: { inputTokens: result.usage.input_tokens, outputTokens: result.usage.output_tokens }, warnings: [] };
    },
  };
}
