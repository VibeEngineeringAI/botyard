/**
 * Every TanStack Query key in the app. Keys are hierarchical, so invalidating
 * a prefix (e.g. `qk.bots.all`) refreshes everything under it.
 * src/lib/events.ts maps live server events onto these keys.
 */
export const qk = {
  health: ["health"] as const,
  settings: ["settings"] as const,

  providers: {
    all: ["providers"] as const,
    models: (id: string) => ["providers", id, "models"] as const,
  },

  bots: {
    all: ["bots"] as const,
    list: ["bots", "list"] as const,
    detail: (id: string) => ["bots", "detail", id] as const,
    capabilities: (id: string) => ["bots", "capabilities", id] as const,
    capabilitiesAll: ["bots", "capabilities"] as const,
  },

  conversations: {
    all: ["conversations"] as const,
    list: ["conversations", "list"] as const,
    detail: (id: string) => ["conversations", "detail", id] as const,
    messages: (id: string) => ["conversations", "messages", id] as const,
  },

  computers: {
    all: ["computers"] as const,
    list: ["computers", "list"] as const,
    detail: (id: string) => ["computers", "detail", id] as const,
    events: ["computers", "events"] as const,
    policy: ["coordinator", "policy"] as const,
  },

  routines: {
    all: ["routines"] as const,
    list: ["routines", "list"] as const,
    detail: (id: string) => ["routines", "detail", id] as const,
    runs: (id: string) => ["routines", "runs", id] as const,
  },

  webhooks: {
    all: ["webhooks"] as const,
    list: ["webhooks", "list"] as const,
    detail: (id: string) => ["webhooks", "detail", id] as const,
    deliveries: (id: string) => ["webhooks", "deliveries", id] as const,
  },

  marketplace: {
    all: ["marketplace"] as const,
    items: (filters: { type?: string; q?: string; category?: string } = {}) => ["marketplace", "items", filters] as const,
    item: (id: string) => ["marketplace", "item", id] as const,
    installs: ["marketplace", "installs"] as const,
  },
} as const;
