/**
 * Who is calling, and what they may see.
 *
 * The auth middleware (see app.ts) puts a `Viewer` on every /api request
 * before any module's handler runs. Handlers read it with `viewerOf(c)`.
 *
 * The middleware resolves the viewer from the session cookie or an
 * `Authorization: Bearer` token (a session token or the server's
 * BOTYARD_API_TOKEN). The functions below are the contract the other modules
 * code against and must keep their signatures.
 */
import type { Context } from "hono";
import { keys, type Conversation, type Viewer } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../context.ts";

const VIEWER_KEY = "botyard.viewer";
const SESSION_KEY = "botyard.session";

/** The built-in admin behind the server's own API token (BOTYARD_API_TOKEN). */
export const SERVICE_VIEWER: Viewer = { userId: "service", role: "admin", name: "Service", email: "service@localhost", via: "service" };

/** Header a TEST may send to act as a given viewer (JSON). Honoured only when the app was created with `testViewers: true`. */
export const TEST_VIEWER_HEADER = "x-botyard-test-viewer";

export function setViewer(c: Context, viewer: Viewer): void {
  c.set(VIEWER_KEY as never, viewer as never);
}

/** Records which session authenticated this request (absent for the API token and test viewers). */
export function setSessionId(c: Context, sessionId: string): void {
  c.set(SESSION_KEY as never, sessionId as never);
}

export function sessionIdOf(c: Context): string | undefined {
  return c.get(SESSION_KEY as never) as string | undefined;
}

/** The caller, or undefined on a public route called without credentials. */
export function optionalViewer(c: Context): Viewer | undefined {
  return c.get(VIEWER_KEY as never) as Viewer | undefined;
}

/** The signed-in caller. Throws 401 when the request has none (which the middleware prevents on protected routes). */
export function viewerOf(c: Context): Viewer {
  const viewer = c.get(VIEWER_KEY as never) as Viewer | undefined;
  if (!viewer) throw new HttpError(401, "unauthorized", "Sign in to continue.");
  return viewer;
}

export function isAdmin(c: Context): boolean {
  return viewerOf(c).role === "admin";
}

export function requireAdmin(c: Context): Viewer {
  const viewer = viewerOf(c);
  if (viewer.role !== "admin") throw new HttpError(403, "forbidden", "Only an admin can do this.");
  return viewer;
}

/**
 * Whether a viewer takes part in a conversation: its owner or a listed member.
 * Conversations with no owner (created before accounts existed, bot-to-bot
 * chats, unattended runs) are visible to every signed-in user of the
 * workspace. Being an admin grants nothing here.
 */
export function isParticipant(conversation: Pick<Conversation, "ownerId" | "memberIds">, viewer: Viewer): boolean {
  if (!conversation.ownerId) return true;
  return conversation.ownerId === viewer.userId || (conversation.memberIds ?? []).includes(viewer.userId);
}

/** Loads a conversation the caller takes part in, or answers 404 (never 403, so ids cannot be probed). */
export async function conversationFor(ctx: AppContext, c: Context, conversationId: string): Promise<Conversation> {
  const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(conversationId));
  if (!doc || !isParticipant(doc.data, viewerOf(c))) throw notFound("Conversation");
  return doc.data;
}
