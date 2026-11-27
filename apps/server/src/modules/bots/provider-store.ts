import { keys, type Provider } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

async function load(ctx: AppContext) {
  const docs = await queryAll<Provider>(ctx.docs, keys.workspace, { prefix: keys.provider("") });
  const providers = new Map(docs.map(doc => [doc.data.id, doc.data]));
  return {
    list: () => structuredClone([...providers.values()]),
    get: (id: string) => structuredClone(providers.get(id)),
    kindOf: (id: string) => providers.get(id)?.kind,
    demoOnly: docs.every(doc => doc.data.kind === "mock"),
  };
}

type Entry = { until: number; pending?: ReturnType<typeof load> };
const entries = new WeakMap<AppContext, Entry>();

/** Routing and display data. Provider keys stay in their stored, encrypted form. */
export async function providersFor(ctx: AppContext) {
  let entry = entries.get(ctx);
  if (!entry) {
    const state: Entry = { until: 0 };
    ctx.onShutdown(ctx.events.subscribe(event => {
      if (event.type === "models.changed") state.pending = undefined;
    }));
    entries.set(ctx, state);
    entry = state;
  }

  while (true) {
    if (!entry.pending || ctx.now() >= entry.until) {
      entry.until = Infinity;
      entry.pending = load(ctx);
    }
    const pending = entry.pending;
    try {
      const snapshot = await pending;
      // If a write landed during a paginated query, discard the entire read.
      if (entry.pending === pending) {
        if (entry.until === Infinity) entry.until = ctx.now() + 2000;
        return snapshot;
      }
    } catch (error) {
      if (entry.pending === pending) entry.pending = undefined;
      throw error;
    }
  }
}
