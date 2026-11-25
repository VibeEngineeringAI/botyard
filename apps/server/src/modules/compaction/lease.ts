import { ConditionFailedError, keys, newId } from "@botyard/core";
import type { AppContext } from "../../context.ts";

const LOCK = "lock#compaction";
const TTL = 90_000;

export async function acquire(ctx: AppContext, id: string) {
  const pk = keys.messages(id);
  // Versions restart after expiry. The unique holder fences release and checkpoint writes.
  const holder = "compaction-holder#" + newId("lease", ctx.now());
  function write(condition: "absent" | "exists") {
    const expiresAt = ctx.now() + TTL;
    return ctx.docs.transact(pk, [LOCK, holder].map(sk => ({ type: "put", sk, data: {}, expiresAt, condition })));
  }
  try {
    await write("absent");
  } catch (error) {
    if (error instanceof ConditionFailedError) return null;
    throw error;
  }
  const controller = new AbortController();
  const timer = setInterval(() => {
    void write("exists").catch(() => {
      clearInterval(timer);
      controller.abort(new Error("The compaction lock could not be renewed."));
    });
  }, TTL / 3);
  timer.unref();
  return {
    holder, signal: controller.signal,
    async release() {
      clearInterval(timer);
      try {
        await ctx.docs.transact(pk, [{ type: "delete", sk: holder, condition: "exists" }, { type: "delete", sk: LOCK }]);
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    },
  };
}
