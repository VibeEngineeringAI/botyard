/**
 * Every TanStack Query key in the app. Keys are hierarchical, so invalidating
 * a prefix (e.g. `qk.bots.all`) refreshes everything under it.
 * src/lib/events.ts maps live server events onto these keys.
 */
export const qk = {
  health: ["health"] as const,
  settings: ["settings"] as const,
  setupReport: ["settings", "setup"] as const,

  auth: {
    config: ["auth", "config"] as const,
    me: ["auth", "me"] as const,
    /** A person's picture, by the picture's own id. */
    picture: (userId: string, pictureId: string) => ["auth", "picture", userId, pictureId] as const,
  },
  users: {
    all: ["users"] as const,
    list: ["users", "list"] as const,
  },

  /** The `models.changed` live event refreshes `qk.providers.all` too (lib/events.ts). */
  providers: {
    all: ["providers"] as const,
    models: (id: string) => ["providers", id, "models"] as const,
    balance: (id: string) => ["providers", id, "balance"] as const,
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
    holder: (id: string) => ["conversations", "holder", id] as const,
    inboxPages: ["conversations", "list", "pages"] as const,
    inbox: (section: "personal" | "bot-dm" | "shared") => ["conversations", "list", "pages", section] as const,
    detail: (id: string) => ["conversations", "detail", id] as const,
    messages: (id: string) => ["conversations", "messages", id] as const,
    checkpoints: (id: string) => ["conversations", "checkpoints", id] as const,
    people: (id: string) => ["conversations", "people", id] as const,
    turn: (id: string) => ["conversations", "turn", id] as const,
  },

  approvals: {
    all: ["approvals"] as const,
    list: ["approvals", "list"] as const,
  },

  notifications: {
    all: ["notifications"] as const,
    channels: ["notifications", "channels"] as const,
    vapid: ["notifications", "vapid"] as const,
  },

  computers: {
    all: ["computers"] as const,
    list: ["computers", "list"] as const,
    detail: (id: string) => ["computers", "detail", id] as const,
    backups: (id: string) => ["computers", "backups", id] as const,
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

  /** Admin only. The `models.changed` live event refreshes `qk.models.all` (lib/events.ts). */
  models: {
    all: ["models"] as const,
    /** Also refreshed by `model-outage.changed`. */
    outage: ["models", "outage"] as const,
    profiles: ["models", "profiles"] as const,
    policies: ["models", "policies"] as const,
    policy: (id: string) => ["models", "policies", id] as const,
  },

  /** Admin only. The `routing.decision` live event refreshes `qk.routing.all` (lib/events.ts). */
  routing: {
    all: ["routing"] as const,
    history: (key: readonly unknown[]) => ["routing", "history", key] as const,
    decisions: (filters: { botId?: string; tier?: string; task?: string; profileId?: string } = {}) => ["routing", "decisions", filters] as const,
    decision: (id: string) => ["routing", "decision", id] as const,
    summary: (days: number) => ["routing", "summary", days] as const,
  },

  /** Admin only. Refreshed by the `routing.decision` live event too: every decision is a counted call. */
  usage: {
    all: ["usage"] as const,
    report: (query: object) => ["usage", "report", query] as const,
    subject: (kind: string, id: string, month?: string) => ["usage", "subject", kind, id, month ?? "current"] as const,
    calls: (filters: object) => ["usage", "calls", filters] as const,
  },

  voiceStatus: (conversationId: string, botId?: string) => ["voice", "status", conversationId, botId ?? "default"] as const,
} as const;
