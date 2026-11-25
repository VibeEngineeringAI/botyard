import { ConditionFailedError, keys, Session, type User, type Viewer } from "@botyard/core";
import type { AppContext, AuthenticatedSession, AuthService } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import type { AuthSettings } from "../../lib/security.ts";
import { randomToken, sha256 } from "./passwords.ts";
import { getUser } from "./users.ts";

const MAX_TOKEN_CHARS = 128;

export interface SessionStore extends AuthService {
  create(user: User, method: Session["method"], userAgent?: string): Promise<{ token: string; session: Session }>;
  end(sessionId: string): Promise<void>;
  /** Ends every session of a user, except `keep` when given. */
  endAllFor(userId: string, keep?: string): Promise<void>;
}

export function viewerFor(user: User): Viewer {
  return { userId: user.id, role: user.role, name: user.name, email: user.email, via: "session" };
}

export function createSessionStore(ctx: AppContext, settings: AuthSettings): SessionStore {
  const listeners = new Set<(sessionId: string) => void>();
  // Renew at most this often, so a busy client does not write on every request.
  const renewEvery = Math.min(3_600_000, Math.floor(settings.sessionIdleMs / 10));

  const notify = (sessionId: string) => {
    for (const listener of listeners) listener(sessionId);
  };

  async function read(sessionId: string) {
    const doc = await ctx.docs.get<Session>(keys.sessionPartition(sessionId), keys.session);
    if (!doc || doc.data.expiresAt <= ctx.now() || doc.data.absoluteExpiresAt <= ctx.now()) return null;
    return doc;
  }

  async function end(sessionId: string, userId?: string) {
    const owner = userId ?? (await ctx.docs.get<Session>(keys.sessionPartition(sessionId), keys.session))?.data.userId;
    await ctx.docs.delete(keys.sessionPartition(sessionId), keys.session);
    if (owner) await ctx.docs.delete(keys.userSessions(owner), keys.userSession(sessionId));
    notify(sessionId);
  }

  return {
    async create(user, method, userAgent) {
      const token = randomToken(32);
      const id = sha256(token);
      const now = ctx.now();
      const absoluteExpiresAt = now + settings.sessionMaxMs;
      const session: Session = {
        id,
        userId: user.id,
        method,
        ...(userAgent ? { userAgent: userAgent.slice(0, 300) } : {}),
        createdAt: now,
        expiresAt: Math.min(now + settings.sessionIdleMs, absoluteExpiresAt),
        absoluteExpiresAt,
      };
      // The index goes first: a session that exists is always reachable by "sign out everywhere".
      await ctx.docs.put(keys.userSessions(user.id), keys.userSession(id), { sessionId: id }, { condition: "absent", expiresAt: absoluteExpiresAt });
      await ctx.docs.put(keys.sessionPartition(id), keys.session, session, { condition: "absent", expiresAt: session.expiresAt });
      // A password change, role change or disable that landed while we were signing in ended
      // the sessions that existed then, not this one. Undo it rather than let it outlive the change.
      const fresh = await getUser(ctx, user.id);
      if (
        !fresh ||
        fresh.data.disabled ||
        fresh.data.role !== user.role ||
        fresh.data.passwordHash !== user.passwordHash
      ) {
        await end(id, user.id);
        throw new ConditionFailedError("The account changed while signing in.");
      }
      return { token, session };
    },

    async authenticate(token): Promise<AuthenticatedSession | null> {
      if (!token || token.length > MAX_TOKEN_CHARS) return null;
      const id = sha256(token);
      const doc = await read(id);
      if (!doc) return null;
      const user = await getUser(ctx, doc.data.userId);
      if (!user || user.data.disabled) return null;
      const result: AuthenticatedSession = { viewer: viewerFor(user.data), sessionId: id };
      const now = ctx.now();
      const session = doc.data;
      if (now - (session.expiresAt - settings.sessionIdleMs) >= renewEvery) {
        const expiresAt = Math.min(now + settings.sessionIdleMs, session.absoluteExpiresAt);
        if (expiresAt > session.expiresAt) {
          try {
            await ctx.docs.put(doc.pk, doc.sk, { ...session, expiresAt }, { condition: { version: doc.version }, expiresAt });
            result.renewedUntil = expiresAt;
          } catch (error) {
            // Another request renewed it (or it was ended) at the same moment; the next request sees the outcome.
            if (!(error instanceof ConditionFailedError)) throw error;
          }
        }
      }
      return result;
    },

    async isSessionActive(sessionId) {
      return (await read(sessionId)) !== null;
    },

    onSessionEnded(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    end: (sessionId) => end(sessionId),

    async endAllFor(userId, keep) {
      const index = await queryAll<{ sessionId: string }>(ctx.docs, keys.userSessions(userId), { prefix: keys.userSession("") });
      for (const entry of index) {
        if (entry.data.sessionId === keep) continue;
        await end(entry.data.sessionId, userId);
      }
    },
  };
}
