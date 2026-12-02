import type { BrowserInputEvent, ScreenSession } from "@botyard/core";
import { ApiError, authedFetch } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";

export interface HandbackDisclosureView {
  url?: string;
  origin?: string;
  title?: string;
  screenshotIncluded: boolean;
  redacted: boolean;
  imageId?: string;
}

export type BrowserControlResponse = ScreenSession & {
  disclosure?: HandbackDisclosureView;
};

async function readApiJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let code = "request_failed";
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      if (body.error?.code) code = body.error.code;
      if (body.error?.message) message = body.error.message;
    } catch {
      // keep default
    }
    throw new ApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

export const browserApi = {
  async getSession(conversationId: string, botId?: string): Promise<ScreenSession | null> {
    const q = botId ? `?botId=${encodeURIComponent(botId)}` : "";
    const res = await authedFetch(apiUrl(`/api/conversations/${encodeURIComponent(conversationId)}/browser${q}`));
    return readApiJson<ScreenSession | null>(res);
  },

  async control(
    conversationId: string,
    body: {
      action: "take" | "return" | "heartbeat";
      note?: string;
      continue?: boolean;
      private?: boolean;
      expectedOrigin?: string;
      expectedTargetId?: string;
      botId?: string;
    },
    options?: { keepalive?: boolean },
  ): Promise<BrowserControlResponse> {
    const res = await authedFetch(apiUrl(`/api/conversations/${encodeURIComponent(conversationId)}/browser/control`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(options?.keepalive ? { keepalive: true } : {}),
    });
    return readApiJson<BrowserControlResponse>(res);
  },

  async sendInput(
    conversationId: string,
    body: { epoch: number; events: BrowserInputEvent[]; botId?: string },
  ): Promise<{ ok: true; epoch: number }> {
    const res = await authedFetch(apiUrl(`/api/conversations/${encodeURIComponent(conversationId)}/browser/input`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return readApiJson<{ ok: true; epoch: number }>(res);
  },

  async openStream(conversationId: string, signal: AbortSignal, botId?: string): Promise<Response> {
    const q = botId ? `?botId=${encodeURIComponent(botId)}` : "";
    return authedFetch(apiUrl(`/api/conversations/${encodeURIComponent(conversationId)}/browser/stream${q}`), {
      signal,
      headers: { accept: "application/vnd.botyard.frames" },
    });
  },
};
