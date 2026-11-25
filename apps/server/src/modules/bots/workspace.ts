import { ConditionFailedError, keys, type Bot, type ModelRouting, type TransactOp } from "@botyard/core";
import type { Context } from "hono";
import type { z } from "zod";
import type { AppContext } from "../../context.ts";
import { queryAll, readJson } from "../../lib/http.ts";

export const palette = ["#3867C8", "#16856B", "#B95528", "#854FB2", "#B43567", "#267F94", "#927018", "#586274"];

// Cross-record invariants (names, references and unused colors) depend on prefix
// queries. A shared version makes those reads conditional at transaction commit.
const revisionKey = "meta#bots-revision";
export async function changeWorkspace<T>(
  ctx: AppContext,
  prepare: () => Promise<{ ops: TransactOp[]; result: T }>,
) {
  for (let attempt = 0; ; attempt++) {
    const revision = await ctx.docs.get(keys.workspace, revisionKey);
    const { ops, result } = await prepare();
    if (!ops.length) return result;
    try {
      await ctx.docs.transact(keys.workspace, [
        { type: "put", sk: revisionKey, data: {}, condition: revision ? { version: revision.version } : "absent" },
        ...ops,
      ]);
      return result;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= 7) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.random() * 2 ** attempt));
    }
  }
}

export async function listBots(ctx: AppContext) {
  return (await queryAll<Bot>(ctx.docs, keys.workspace, { prefix: keys.bot("") })).map(doc => doc.data);
}

export function providerIds(routing: ModelRouting | undefined) {
  if (!routing) return new Set<string>();
  const refs = [routing.primary, ...routing.fallbacks];
  if (routing.cheap) refs.push(routing.cheap);
  return new Set(refs.map(ref => ref.provider));
}

// Zod applies defaults even to omitted optional properties in these schemas.
export async function readPatch<S extends z.ZodObject>(c: Context, schema: S) {
  const parsed = await readJson(c, schema);
  const raw = await c.req.json<object>();
  for (const key of Object.keys(parsed)) {
    if (!Object.hasOwn(raw, key)) delete parsed[key];
  }
  return parsed;
}
