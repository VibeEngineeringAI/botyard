import { ConditionFailedError, KEY_PATTERN, keys, type Doc, type PublicUser, type TransactOp, type User } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { sha256 } from "./passwords.ts";

/**
 * Bumped by every change that adds or removes an admin, so rules that count
 * admins ("the last enabled admin cannot be demoted") hold under concurrency:
 * the count is read after this document, and the write is conditional on it.
 */
const REVISION = "meta#users-revision";

export interface IndexDoc {
  userId: string;
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
export const emailKey = (email: string) => keys.userByEmail(sha256(normalizeEmail(email)));
export const oidcKey = (issuer: string, subject: string) => keys.userByOidc(sha256(`${issuer}\n${subject}`));

export function publicUser({ passwordHash, ...rest }: User): PublicUser {
  return { ...rest, hasPassword: Boolean(passwordHash) };
}

export async function getUser(ctx: AppContext, id: string): Promise<Doc<User> | null> {
  const sk = keys.user(id);
  if (!KEY_PATTERN.test(sk)) return null;
  return ctx.docs.get<User>(keys.workspace, sk);
}

export async function listUsers(ctx: AppContext): Promise<Doc<User>[]> {
  return queryAll<User>(ctx.docs, keys.workspace, { prefix: keys.user("") });
}

export async function anyUserExists(ctx: AppContext): Promise<boolean> {
  return (await ctx.docs.query(keys.workspace, { prefix: keys.user(""), limit: 1 })).items.length > 0;
}

async function viaIndex(ctx: AppContext, sk: string): Promise<Doc<User> | null> {
  const index = await ctx.docs.get<IndexDoc>(keys.workspace, sk);
  if (!index) return null;
  return getUser(ctx, index.data.userId);
}

export const findByEmail = (ctx: AppContext, email: string) => viaIndex(ctx, emailKey(email));
export const findByOidc = (ctx: AppContext, issuer: string, subject: string) => viaIndex(ctx, oidcKey(issuer, subject));

export const enabledAdmins = (users: User[]) => users.filter((user) => user.role === "admin" && !user.disabled);

/** The writes that create a user with its unique email (and identity) index documents. */
export function createUserOps(user: User): TransactOp[] {
  const ops: TransactOp[] = [
    { type: "put", sk: keys.user(user.id), data: user, condition: "absent" },
    { type: "put", sk: emailKey(user.email), data: { userId: user.id } satisfies IndexDoc, condition: "absent" },
  ];
  if (user.oidc) ops.push({ type: "put", sk: oidcKey(user.oidc.issuer, user.oidc.subject), data: { userId: user.id } satisfies IndexDoc, condition: "absent" });
  return ops;
}

/**
 * Runs a change to the set of users atomically with the revision document.
 * `prepare` sees every user as it was after the revision was read; when another
 * change commits first, it runs again. A ConditionFailedError from `prepare`'s
 * own writes (an email taken meanwhile) also retries, so `prepare` must check
 * uniqueness itself and throw a clear error.
 */
export async function changeUsers<T>(
  ctx: AppContext,
  prepare: (users: Doc<User>[]) => Promise<{ ops: TransactOp[]; result: T }> | { ops: TransactOp[]; result: T },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const revision = await ctx.docs.get(keys.workspace, REVISION);
    const { ops, result } = await prepare(await listUsers(ctx));
    if (!ops.length) return result;
    try {
      await ctx.docs.transact(keys.workspace, [
        { type: "put", sk: REVISION, data: {}, condition: revision ? { version: revision.version } : "absent" },
        ...ops,
      ]);
      return result;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5 * 2 ** attempt));
    }
  }
}
