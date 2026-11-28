/**
 * TEST ONLY. A large, deterministic workspace for the chat list: 512 bots of
 * the viewer, the workspace and other people, 125 groups, chats between bots,
 * pre-account chats, computers, unread counts and connection requests.
 * Used by ChatsLayout.rerender.test.tsx; never imported by the app.
 */
import type { Bot, Computer, ConversationListItem, PublicUser } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";

const ADJECTIVES = ["Amber", "Brisk", "Cobalt", "Dusky", "Ember", "Frost", "Gilded", "Hazel", "Indigo", "Jade", "Keen", "Lunar", "Mossy", "Noble", "Opal", "Quiet"];
const NOUNS = ["Scout", "Ledger", "Pilot", "Herald", "Warden", "Courier", "Tinker", "Archivist", "Sentry", "Clerk", "Ranger", "Oracle", "Mason", "Steward", "Weaver", "Falcon"];
const ROLES = ["Triages support tickets", "Watches the deploy queue", "Summarises sales calls", "Reconciles invoices", "Drafts release notes", "Answers HR questions", "Monitors uptime", "Tags billing emails"];
const PREVIEWS = ["Done — opened a pull request.", "Staging deploy check passed.", "Tagged 6 new tickets as billing.", "Waiting for your approval.", "Here is this week's summary.", "No new alerts overnight."];
const STATES: Computer["state"][] = ["ready", "busy", "idle", "stopped"];
const T0 = 1_760_000_000_000;

export interface SidebarWorkspace {
  bots: Bot[];
  personal: ConversationListItem[];
  between: ConversationListItem[];
  shared: ConversationListItem[];
  computers: Computer[];
}

/**
 * Bot i belongs to: the workspace (i % 8 < 2), the viewer (2..4) or one of five
 * other people (5..7). Most of the viewer's and workspace bots have a direct
 * chat, as do 24 other people's bots; 16 bots are archived; 64 have a computer.
 * Every other person's bot asks to talk with one of the viewer's bots; a fifth
 * of those are already answered.
 */
export function sidebarWorkspace(viewer: PublicUser, size = { bots: 512, groups: 125 }): SidebarWorkspace {
  const base = fixtureBots[0]!;
  const creator = (i: number) => (i % 8 < 2 ? undefined : i % 8 < 5 ? viewer.id : `u_p${i % 5}`);
  const mine: number[] = [];
  for (let i = 0; i < size.bots; i++) if (creator(i) === viewer.id) mine.push(i);
  const id = (i: number) => `b_${String(i).padStart(3, "0")}`;
  const bots: Bot[] = [];
  for (let i = 0; i < size.bots; i++) {
    const createdBy = creator(i);
    const connectedBots: string[] = [];
    if (createdBy && createdBy !== viewer.id && mine.length) connectedBots.push(id(mine[(i * 7) % mine.length]!));
    const { createdBy: _baseCreator, ...unowned } = base;
    const bot: Bot = {
      ...unowned,
      id: id(i),
      name: `${ADJECTIVES[i % 16]} ${NOUNS[Math.floor(i / 16) % 16]}${i >= 256 ? ` ${Math.floor(i / 256) + 1}` : ""}`,
      role: ROLES[i % ROLES.length]!,
      color: `#${((i * 2654435761) >>> 8).toString(16).padStart(6, "0").slice(0, 6)}`,
      computer: { ...base.computer, enabled: i % 8 === 3 },
      connectedBots,
      createdAt: T0 - (size.bots - i) * 60_000,
      updatedAt: T0,
      ...(createdBy ? { createdBy } : {}),
      ...(i % 32 === 9 ? { archived: { at: T0 - 86_400_000, by: viewer.id, byName: viewer.name, purgeAt: T0 + 20 * 86_400_000 } } : {}),
    };
    bots.push(bot);
  }
  // Answer a fifth of the requests: the viewer's bot ticks the asker back.
  for (let i = 0; i < size.bots; i++) {
    const asker = bots[i]!;
    if (i % 5 !== 0 || !asker.connectedBots?.length) continue;
    const target = bots.find((b) => b.id === asker.connectedBots![0])!;
    target.connectedBots = [...(target.connectedBots ?? []), asker.id];
  }

  const base2 = fixtureConversations[0]!;
  const conv = (cid: string, kind: ConversationListItem["kind"], botIds: string[], n: number, extra: Partial<ConversationListItem> = {}): ConversationListItem => {
    const { ownerId: _owner, awaitingApproval: _a, ...rest } = base2;
    return {
      ...rest,
      id: cid,
      kind,
      title: "",
      botIds,
      memberIds: [],
      ownerId: viewer.id,
      lastMessageAt: T0 - n * 97_000,
      lastMessagePreview: PREVIEWS[n % PREVIEWS.length],
      createdAt: T0 - 10_000_000,
      updatedAt: T0 - n * 97_000,
      unread: n % 5 === 0 ? (n % 13) + 1 : 0,
      ...extra,
    };
  };
  const personal: ConversationListItem[] = [];
  let n = 0;
  for (let i = 0; i < size.bots; i++) {
    const b = bots[i]!;
    const chats = b.createdBy === viewer.id || b.createdBy === undefined ? i % 5 !== 4 : i % 13 === 0;
    if (chats) personal.push(conv(`c_${b.id}`, "direct", [b.id], n++, i % 41 === 0 ? { awaitingApproval: { botId: b.id, since: T0 } } : {}));
  }
  for (let g = 0; g < size.groups; g++) {
    const botIds = [0, 1, 2].map((k) => id((g * 11 + k * 37) % size.bots));
    personal.push(conv(`g_${String(g).padStart(3, "0")}`, "group", botIds, n++, { title: g % 6 === 0 ? "" : `${NOUNS[g % 16]} room ${g}`, memberIds: g % 3 ? ["u_p1"] : [] }));
  }
  personal.sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
  const at = (i: number) => i % size.bots;
  const between = Array.from({ length: 20 }, (_, k) => conv(`dm_${k}`, "bot-dm", [id(at(k * 3)), id(at(k * 3 + 1))], k * 7, { title: `${bots[at(k * 3)]!.name} ↔ ${bots[at(k * 3 + 1)]!.name}`, unread: 0 }));
  const shared = Array.from({ length: 6 }, (_, k) => {
    const { ownerId: _o, ...row } = conv(`s_${k}`, "direct", [id(at(k * 5))], k * 9, { title: `Old ${bots[at(k * 5)]!.name}`, unread: 0 });
    return row as ConversationListItem;
  });
  const computers: Computer[] = bots
    .filter((b) => b.computer.enabled)
    .map((b, k): Computer => ({ id: `k_${b.id}`, botId: b.id, name: `${b.id}-vm`, state: STATES[k % STATES.length]!, provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], createdAt: T0, updatedAt: T0 }));
  return { bots, personal, between, shared, computers };
}
