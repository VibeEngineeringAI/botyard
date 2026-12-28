/**
 * DEV ONLY. A fake API that backs the real screens with fixture data, for
 * screenshots and for working on the UI before the server modules exist.
 * Not part of production builds (only imported under `import.meta.env.DEV`).
 *
 * Open http://localhost:5181/dev/fixtures?to=/chats/c_atlas&theme=dark
 * Fixture mode then lasts for the tab (sessionStorage) until you close it.
 *
 *   empty=1          an empty inbox workspace for the first-chat checklist
 *   as=member        sign in as a member (member-shaped bots, messages, stream)
 *   auth=signed-out  no session: the app shows sign-in
 *   auth=setup       a server with no users yet: the app shows first-run setup
 *   sso=1            the server also offers single sign-on ("Pocket ID")
 *   waiting=1        every chat has a message that was sent while a bot was answering and is not read yet
 *                    (add working=<botId> so a bot is answering)
 */
import { Bot, BotInput, ConversationInput, type Checkpoint, type Computer, type Conversation, type MemoryEntry, type Message, type ModelProfile, type PendingApprovalItem, type ProviderModel, type ProviderTestResult, type PublicProvider, type PublicUser, type PublicWebhookEndpoint, type Routine, type RoutineRun } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS, forMemberBot, forMemberCheckpoint, forMemberComputer, forMemberMessage, forMemberStreamMetadata } from "@botyard/core/rules";
import { setFetch } from "../lib/api.ts";
import { setThemePreference } from "../lib/theme.ts";
import { fixtureDecisions, fixtureUsage, fixtureUsageSubject } from "./usageFixtures.ts";

const FLAG = "botyard.fixtures";
const OPTIONS = "botyard.fixtures.options";

interface FixtureOptions {
  as: "admin" | "member";
  auth: "signed-in" | "signed-out" | "setup";
  sso: boolean;
  waiting?: boolean;
  empty?: boolean;
  /** `archive=b_atlas,b_wren`: those bots are archived, and two more archived bots (Quill, Moss) exist. */
  archive?: string[];
  /** Override Atlas's computer state for screenshots (`booting`, `stopped`, `failed`, `none`). */
  computer?: "booting" | "stopped" | "failed" | "none";
  /** Comma-separated sections that answer 500 (`computers`, `routines`, `webhooks`, `notifications`, `capabilities`). */
  fail?: string[];
}
function options(): FixtureOptions {
  try {
    return { as: "admin", auth: "signed-in", sso: false, ...(JSON.parse(sessionStorage.getItem(OPTIONS) ?? "{}") as Partial<FixtureOptions>) };
  } catch {
    return { as: "admin", auth: "signed-in", sso: false };
  }
}
const T0 = new Date();
T0.setHours(10, 40, 0, 0);
const at = (min: number) => T0.getTime() + min * 60_000;

const routing = (model: string) => ({ primary: { provider: "p_or", model }, fallbacks: [] });
const computer = (memoryMiB = 256) => ({ enabled: true, autoStart: false, memoryMiB, diskMiB: 2048, distro: "alpine" as const, network: true, idleShutdownSeconds: 600 });
const bot = (id: string, name: string, role: string, color: string, glyph: Bot["glyph"], model: string, hasComputer = true): Bot => ({
  id,
  name,
  role,
  instructions: "",
  color,
  glyph,
  routing: routing(model),
  computer: hasComputer ? computer() : { ...computer(), enabled: false },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: at(-10_000),
  updatedAt: at(-10_000),
});

export const fixtureBots: Bot[] = [
  // Ada's and Mo's bots: Atlas and Juno are connected; Juno also asks to talk with Ada's Hacker News Bot.
  { ...bot("b_atlas", "Atlas", "Research", "#6D4AD9", "circle", "anthropic/claude-sonnet-5.5"), createdBy: "u_ada", connectedBots: ["b_juno"] },
  { ...bot("b_juno", "Juno", "Ops", "#2E6F9E", "triangle", "openai/gpt-6-mini"), createdBy: "u_mo", connectedBots: ["b_atlas", "b_digest"] },
  bot("b_pike", "Pike", "Support triage", "#9C3D78", "hex", "google/gemini-3-flash"),
  bot("b_wren", "Wren", "Release notes", "#6B7A1E", "bars", "openrouter/auto"),
  // Just created: still asking what it is for.
  { ...bot("b_digest", "Hacker News Bot", "", "#B45309", "diamond", "anthropic/claude-haiku-5.5"), createdBy: "u_ada", setup: { state: "pending", purpose: "", revision: 0 } },
];
fixtureBots[0]!.instructions = "You research questions for the product team and cite the sources behind every conclusion.\n\n- Say how sure you are, and what would settle an open question.\n- Keep answers under 200 words unless asked for depth.";
fixtureBots[0]!.setup = { state: "ready", purpose: "Researches questions for the product team, cites its sources and says how sure it is.", revision: 3, source: "review", updatedAt: Date.now() - 3 * 86_400_000 };

const comp = (id: string, botId: string, name: string, state: Computer["state"], extra: Partial<Computer> = {}): Computer => ({
  id,
  botId,
  name,
  state,
  provider: "mock",
  memoryMiB: 256,
  distro: "alpine",
  leases: [],
  createdAt: at(-10_000),
  updatedAt: at(0),
  ...extra,
});

const now = () => Date.now();
export const fixtureComputers = (): Computer[] => [
  comp("k_atlas", "b_atlas", "atlas-01", "busy", {
    startedAt: now() - (42 * 60 + 17) * 1000,
    leases: [{ id: "l1", holder: "chat:c_atlas", acquiredAt: now() - 60_000, expiresAt: now() + 60_000 }],
    lastSnapshot: { key: "snap/atlas", at: at(-88), bytes: 48_000_000 },
  }),
  comp("k_juno", "b_juno", "juno-01", "ready", { startedAt: now() - 3_600_000 }),
  comp("k_pike", "b_pike", "pike-01", "idle", {
    startedAt: now() - 7_200_000, idleSince: now() - 60_000, shutdownAt: now() + 9 * 60_000 + 41_000,
    image: "alpine-chromium:d108a1442cee06df5c89c0df37ed8052402a203868b1ed87c9ff1905268f5357", updateAvailable: true,
  }),
];

export const fixtureUsers: PublicUser[] = [
  { id: "u_ada", email: "ada@example.com", name: "Ada Okafor", role: "admin", disabled: false, hasPassword: true, lastLoginAt: at(-30), createdAt: at(-20_000), updatedAt: at(-20_000) },
  { id: "u_mo", email: "mo@example.com", name: "Mo Lindqvist", role: "member", disabled: false, hasPassword: true, lastLoginAt: at(-200), createdAt: at(-15_000), updatedAt: at(-15_000) },
  { id: "u_sam", email: "sam@example.com", name: "Sam Reyes", role: "member", disabled: false, hasPassword: false, createdAt: at(-9_000), updatedAt: at(-9_000) },
  { id: "u_kit", email: "kit@example.com", name: "Kit Ward", role: "member", disabled: true, hasPassword: true, lastLoginAt: at(-30_000), createdAt: at(-40_000), updatedAt: at(-1_000) },
];
/** A drawn placeholder portrait (256x256 WebP), so screens with a profile picture can be looked at. */
const FIXTURE_PICTURE = "UklGRtQFAABXRUJQVlA4IMgFAACQJwCdASoAAQABPp1Oo0ylpKMiJNPIMLATiWdu/HxjWXo9Cnn3SIcvlft+nEX9fN6M+COkXEaqeeW78b40Mla/uv7r+7al+roU//SwVyX+dQqpfx+9bnX7cjYOhQ9D7j4sBlKbWir0x8Xeg7cdvycbBK0ycjl/TSWyv33mzEh/cCw8qu10v+Eg6vZnbfYIhZp9TOkxG+E4QTv+sFv+JsH/bvJ4DzXpdjNCDkSIasy3XSNQfx0ZafxG0xqSVpptn8AHjXs8vBPC4hFVnf1CtvO0OKN544RMdn2ubv4Fh35RlQPvRZ15X9t3/feh/aRLjKSlarGXtR3TQz4gnKzUvy1EyodhdyhSndWibXCLv+cWZxAIK3uXh6PUj/e98rIc3I/TXaJtudZF1IvD7m+hZPweqXA+mFwlqHBJn6FRyddHSkiuuCaAAP7qoU//IMf1ofzD4jv+HPk77Yx30HfKWIoS67FppXdOMO4NMU3jf9w9H2AFw8ORlVy+qGihsAZrVh46GcEAOxLHi8i5QeAzc7AjsncgoHtGb+OoY7tXunrsgwmbYbZDwycRi4QBHk8oQgiAFf1qNLGCmGGFXzfH8k9M+Galj00C6vtFPB6/LR0iPkwCCav96ytE5sEHf3MllBheX+heoMLp6I8MwB7o1i1ERSoqg/1pfu/B1NXj6cTiqSgNBozdjRTuWhOmWXcPdEb4gyclbDP/5ir3Lg3Teu6ZiCzx6EiUuY4jZEbS1oRXZrVu1IDB5S9B0sjTMdHnIGxYnzBsI/Bd/agI+1IQh0l7dciRZyB9MMBQSwGiJXzdu3it0LwnJfzIe9d5z0Jx0/Py5SQz4Epk7rlWif6g526lgmPXwTC2/RQbH/kKBSNgp9ZGZN1ri2jkUNLnQ6EFgvkY2U6QB3QLDh5rv+zzWjVZfhLtLgHDcnZVqe+udx0k/3K0hqWFSGOLfgcRLEzftS7SaV5cwbM9jCqsIHEXf8hMHtCFSinrenE/yfgaIz2wozAsf1NJ9fD5dFNgGsyTjX0+qUPkaoyYwKK9KjDbMK708k5NMY0zQJBdf9XlY4FirGWz8bqCMN/HqxXcfspYulBiWMIVjHRU/taaznmcNDCJuhOu7fIIJ9/QkAhmQ/Em3KadfcKpn309qDK+ZzxqZVyLHJFXrhA5rpmRlpxdluUBtLXPU8L8wHlrWjfs0PauDPqO3GwdHEGXjm0ZNp4rK6IUyUhYAbMI8IHq0gqGk/eapcvJaBUBNh2eUHKodhajZ8kO2i5DOrE2UO7pA+jRgJDuFQ0ZIuD9kkFqGhc1nMvJQyIUbNGF+LTGkuLdz0NtbbDBfrZhHrwT0spNEhGvSvOEBiXzZ1j3jGulBS8s7PU4gWUONvHOH5hI6Gb1bPnBuM+cyl6rGbLlN5JowDJXJ5rH7iSZxGBNNK0E3ObYalJ3NSN5pWmGZss+OWgUidzM4JS65x5bILttB+To/Xll4c+TF6h/m/UXgLpBA/GiXFKOagHQQbhESkjL/lGnKMI5M4yIu1vam1JutLLHIS7b51vrzZF9PUO5Z0IwVoI77eL2YzW0BOeH1C+5whYXKVZTf4pN5v220DioZA/aW7LwSgYzzTCB1qUR8IwYagPu0y1kUmuS1eau1RLA0/tIfMmbQafXlFAkY49TvKSyTDK1RVajGIW4bKFaLii0FotqOVQfurLWjjD0CFhBxstaa1XfNjQ7EiFjgBdHk0IPHzFEEVWa5fdSsyND383b0VJ30s39VKK9TjRt2AKRSqAmzSAzFA4Dknzx2bpferxSViYIdXFuuA+VLbOrlLjiCYtCnlc9ChPrVczhuKcguWtVgkKmPlVOSXeHZnxoJyhVcZ24BHMhcxGpT8HuMfSKh/4u2dKeDFwejQr6eBeJvlWV3+RZatiEVl/IlhZQBcHnxSdpW2pQ0JdBlJhLHGg2Gs95boO0xiYkVnoWb93GB6IZA+Jf7Je1OaHOFoAA";
const pictures = new Map<string, Blob>([["u_ada", new Blob([Uint8Array.from(atob(FIXTURE_PICTURE), (ch) => ch.charCodeAt(0))], { type: "image/webp" })]]);
const pictureOf = (blob: Blob, id: string): NonNullable<PublicUser["picture"]> => ({ id, contentType: "image/webp", bytes: blob.size, width: 256, height: 256, updatedAt: at(-60) });
fixtureUsers[0]!.picture = pictureOf(pictures.get("u_ada")!, "pic_fixture");
const viewer = (): PublicUser => (options().as === "member" ? fixtureUsers[1]! : fixtureUsers[0]!);

// Memory, read-only: the lists answer the Memory page's filters; saving is not faked.
const memory = (id: string, where: Pick<MemoryEntry, "scope" | "ownerId" | "botId">, title: string, content: string, tags: string[], pinned: boolean, source: MemoryEntry["source"], min: number): MemoryEntry => ({
  id, ...where, title, content, tags, pinned, source, revision: 1, createdAt: at(min), updatedAt: at(min),
});
const fixtureMemory: MemoryEntry[] = [
  memory("mem_atlas_1", { scope: "bot", botId: "b_atlas" }, "Cite every source", "Link the source behind each conclusion, and say how sure you are.", ["style"], true, { type: "manual", userId: "u_ada" }, -9_000),
  memory("mem_atlas_2", { scope: "bot", botId: "b_atlas" }, "Product team glossary", "\"Activation\" means a workspace that sent ten messages in its first week.", ["glossary"], true, { type: "bot", botId: "b_atlas", conversationId: "c_atlas", userId: "u_ada" }, -4_000),
  memory("mem_atlas_3", { scope: "bot", botId: "b_atlas" }, "Weekly digest", "The research digest goes out on Fridays before 15:00 UTC.", ["schedule"], false, { type: "bot", botId: "b_atlas", conversationId: "c_atlas", userId: "u_ada" }, -1_500),
  memory("mem_ada_1", { scope: "user", ownerId: "u_ada" }, "Preferred tone", "Keep answers brief and concrete. Bullet lists over paragraphs.", ["style"], true, { type: "bot", botId: "b_atlas", conversationId: "c_atlas", userId: "u_ada" }, -6_000),
  memory("mem_ada_2", { scope: "user", ownerId: "u_ada" }, "Timezone", "Europe/Lisbon. Mornings are for deep work: no meetings before 11:00.", ["profile"], false, { type: "manual", userId: "u_ada" }, -2_000),
  memory("mem_ws_1", { scope: "workspace" }, "Deploy window", "Deploy on Tuesday mornings UTC. Never on a Friday.", ["ops"], true, { type: "manual", userId: "u_ada" }, -8_000),
];

const conv = (id: string, kind: Conversation["kind"], title: string, botIds: string[], preview: string, last: number, maxBotTurns = 3, memberIds: string[] = []): Conversation => ({
  id,
  kind,
  title,
  botIds,
  maxBotTurns,
  ownerId: "u_ada",
  memberIds,
  lastMessageAt: last,
  lastMessagePreview: preview,
  createdAt: at(-10_000),
  updatedAt: last,
});

export const fixtureConversations: Conversation[] = [
  { ...conv("c_atlas", "direct", "Atlas", ["b_atlas"], "Wants to send an email — needs approval", at(6)), awaitingApproval: { botId: "b_atlas", since: at(6) } },
  conv("c_juno", "direct", "Juno", ["b_juno"], "Staging deploy check passed.", at(4)),
  conv("c_pike", "direct", "Pike", ["b_pike"], "Tagged 6 new tickets as billing.", at(-42)),
  conv("c_wren", "direct", "Wren", ["b_wren"], "Draft for v2.4 is ready to review.", at(-1500)),
  conv("c_digest", "direct", "Hacker News Bot", ["b_digest"], "What should I send you?", at(7)),
  conv("g_launch", "group", "Launch room", ["b_atlas", "b_juno", "b_wren"], "3 of 3 bot turns used — waiting for you", at(205), 3, ["u_mo", "u_sam"]),
  conv("g_support", "group", "Support rota", ["b_pike", "b_juno"], "Pike: Escalated one to Juno.", at(-2900)),
  // Juno asked Atlas on the person's behalf (an @ pick in the chat with Juno).
  { ...conv("dm_juno_atlas", "bot-dm", "Juno ↔ Atlas", ["b_juno", "b_atlas"], "Both rollbacks came from the same retry change.", at(5)), ownerId: undefined, sourceConversationId: "c_juno" },
  { ...conv("g_shared", "group", "Workspace notes", ["b_wren"], "Notes from the original workspace.", at(-3100)), ownerId: undefined },
];

const msg = (id: string, conversationId: string, author: Message["author"], parts: Record<string, unknown>[], createdAt: number, model?: string): Message => ({
  id,
  conversationId,
  author,
  role: author.type === "user" ? "user" : author.type === "bot" ? "assistant" : "system",
  parts,
  meta: model ? { model, provider: "p_or", inputTokens: 1840, outputTokens: 412 } : {},
  createdAt,
});

/** c_atlas: the first two messages are summarised; the first is pinned. */
const fixtureCheckpoints: Record<string, Checkpoint[]> = {
  c_atlas: [
    {
      id: "cp2",
      conversationId: "c_atlas",
      coversThrough: "m2",
      messagesCovered: 2,
      previousId: "cp1",
      summary:
        "The person asked Atlas to verify the webhook retry fix on harbor-api and, if it passes, tell Dana.\n\n- Atlas ran the webhook suite three times on fix/webhook-retry: all 77 tests passed each run.\n- The fix uses exponential backoff with jitter (capped at 30s) and idempotency keys of the form dlv:<deliveryId>.\n- Juno confirmed staging runs the fix build.",
      tokensBefore: 18_420,
      tokensAfter: 2_310,
      model: { provider: "p_or", model: "openai/gpt-6-mini" },
      reason: "threshold",
      createdAt: at(5),
    },
    {
      id: "cp1",
      conversationId: "c_atlas",
      coversThrough: "m1",
      messagesCovered: 1,
      summary: "The person asked Atlas to verify the webhook retry fix.",
      tokensBefore: 9_100,
      tokensAfter: 1_020,
      model: { provider: "p_or", model: "openai/gpt-6-mini" },
      reason: "manual",
      createdAt: at(3),
    },
  ],
};
const user = { type: "user" } as const;
const b = (botId: string) => ({ type: "bot", botId }) as const;
const text = (t: string) => ({ type: "text", text: t, state: "done" });
const sharedFileId = (n: number) => `file_01k${"0".repeat(22)}${n}`;
/** A model that keeps its reasoning to itself still sends the part: no text, only the provider's signature. */
const sealedReasoning = () => ({ type: "reasoning", text: "", state: "done", providerMetadata: { anthropic: { signature: "c2VhbGVk" } } });

const testOutput = `Switched to branch 'fix/webhook-retry'
 ✓ webhooks/signature.test.ts (12)
 ✓ webhooks/idempotency.test.ts (9)
 ✓ webhooks/retry.test.ts (14)   run 1 of 3
 ✓ webhooks/retry.test.ts (14)   run 2 of 3
 ✓ webhooks/retry.test.ts (14)   run 3 of 3
Test Files  5 passed (5)
     Tests  77 passed (77)`;

/** A page a bot drew with show_html: a chart and a table, static, using the theme's colours. */
const DEPLOY_CHART = '<style>\n  h3{margin:0 0 4px;font-size:15px} p{margin:0 0 12px;color:var(--muted);font-size:13px}\n  .bar{fill:var(--chart-1)} .bar.fail{fill:var(--chart-5)} text{fill:var(--muted);font-size:11px}\n  table{width:100%;margin-top:14px;font-size:13px} th,td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:left}\n  th{color:var(--muted);font-weight:500} td.n{text-align:right;font-family:var(--font-mono)}\n</style>\n<h3>Deploys last week</h3><p>31 deploys, 2 rolled back. Busiest day: Thursday.</p>\n<svg viewBox="0 0 420 170" width="100%" role="img" aria-label="Deploys per day">\n  <line x1="30" y1="140" x2="410" y2="140" stroke="var(--border)"/>\n  <g><rect class="bar" x="44" y="92" width="34" height="48" rx="3"/><text x="61" y="156" text-anchor="middle">Mon</text><text x="61" y="86" text-anchor="middle">4</text></g>\n  <g><rect class="bar" x="98" y="68" width="34" height="72" rx="3"/><text x="115" y="156" text-anchor="middle">Tue</text><text x="115" y="62" text-anchor="middle">6</text></g>\n  <g><rect class="bar" x="152" y="80" width="34" height="60" rx="3"/><text x="169" y="156" text-anchor="middle">Wed</text><text x="169" y="74" text-anchor="middle">5</text></g>\n  <g><rect class="bar" x="206" y="20" width="34" height="120" rx="3"/><text x="223" y="156" text-anchor="middle">Thu</text><text x="223" y="14" text-anchor="middle">10</text></g>\n  <g><rect class="bar" x="260" y="92" width="34" height="48" rx="3"/><rect class="bar fail" x="260" y="68" width="34" height="24" rx="3"/><text x="277" y="156" text-anchor="middle">Fri</text><text x="277" y="62" text-anchor="middle">6</text></g>\n  <g><rect class="bar fail" x="330" y="24" width="10" height="10" rx="2"/><text x="346" y="33">rolled back</text></g>\n</svg>\n<table><tr><th>Service</th><th>Deploys</th><th>Rolled back</th></tr>\n<tr><td>harbor-api</td><td class="n">14</td><td class="n">1</td></tr><tr><td>harbor-web</td><td class="n">11</td><td class="n">0</td></tr><tr><td>billing-worker</td><td class="n">6</td><td class="n">1</td></tr></table>\n<p style="margin-top:12px"><a href="https://ci.example.com/deploys?week=47" style="color:var(--accent)">Open the deploy log</a></p>';

export const fixtureMessages: Record<string, Message[]> = {
  c_juno: [
    msg("j1", "c_juno", user, [text("How did last week's deploys go? A chart would help.")], at(2)),
    msg("j2", "c_juno", { type: "bot", botId: "b_juno" }, [
      { type: "tool-show_html", toolCallId: "html1", state: "output-available", input: { title: "Deploys last week", html: DEPLOY_CHART }, output: { shown: true } },
      text("Thursday carried a third of the week's deploys. Both rollbacks were on Friday, one each in harbor-api and billing-worker."),
    ], at(4), "openai/gpt-6-mini"),
    // The person picked Atlas with @: Botyard asked it first and stored its reply as a note.
    msg("j3", "c_juno", user, [text("@Atlas do both rollbacks have the same cause?"), { type: "data-botyard-handoff", data: { botIds: ["b_atlas"] } }], at(4.5)),
    msg("j4", "c_juno", { type: "system" }, [
      text("The person picked Atlas for their message above, so Botyard passed it on. Atlas replied:\n\nYes. Both came from the **retry change** in `harbor-common` 2.3.1: it retried non-idempotent POSTs. Pinning 2.3.0 fixed both services."),
      { type: "data-botyard-handoff-result", data: { for: "j3", botId: "b_atlas", state: "done", ok: true, conversationId: "dm_juno_atlas" } },
    ], at(5)),
    msg("j5", "c_juno", { type: "bot", botId: "b_juno" }, [text("Atlas traced both to the same retry change, so it's one fix: keep `harbor-common` pinned at 2.3.0 until 2.3.2 ships.")], at(5.2), "openai/gpt-6-mini"),
    // Still being asked: the note before the reply comes back.
    msg("j6", "c_juno", user, [text("@Atlas is 2.3.2 out yet?"), { type: "data-botyard-handoff", data: { botIds: ["b_atlas"] } }], at(5.5)),
    msg("j7", "c_juno", { type: "system" }, [text("Asking Atlas…"), { type: "data-botyard-handoff-result", data: { for: "j6", botId: "b_atlas", state: "asking", ok: false } }], at(5.6)),
  ],
  // Files Pike shared from its computer: one refused, then a video and audio with players, a plain download and one still copying.
  c_pike: [
    msg("p1", "c_pike", user, [text("Can you send me the raw screen capture from yesterday's support call?")], at(-50)),
    msg("p2", "c_pike", b("b_pike"), [
      { type: "tool-computer_share_file", toolCallId: "sf1", state: "output-error", input: { path: "captures/raw-screen-capture.mkv" }, errorText: "That file is 2.3 GiB. Files shared in a chat can be up to 1024 MiB each." },
      text("The raw capture is too large to share here. I can send the call's audio and transcript instead."),
    ], at(-49), "google/gemini-3-flash"),
    msg("p3", "c_pike", user, [text("Do that. And download the Big Buck Bunny trailer and the full film for the support page.")], at(-46)),
    msg("p4", "c_pike", b("b_pike"), [
      text("Here's the trailer at 720p, then the call and its transcript. The full film is still copying."),
      { type: "tool-computer_share_file", toolCallId: "sf2", state: "output-available", input: { path: "videos/Big Buck Bunny [aqz-KE-bpKQ].mp4" }, output: { fileId: sharedFileId(1), name: "Big Buck Bunny [aqz-KE-bpKQ].mp4", mediaType: "video/mp4", bytes: 50_541_363 } },
      { type: "tool-computer_share_file", toolCallId: "sf3", state: "output-available", input: { path: "calls/2026-11-27.m4a", name: "Support call 27 Nov, billing escalation.m4a" }, output: { fileId: sharedFileId(2), name: "Support call 27 Nov, billing escalation.m4a", mediaType: "audio/mp4", bytes: 18_874_368 } },
      { type: "tool-computer_share_file", toolCallId: "sf4", state: "output-available", input: { path: "calls/2026-11-27-transcript.pdf" }, output: { fileId: sharedFileId(3), name: "2026-11-27-transcript.pdf", mediaType: "application/pdf", bytes: 412_806 } },
      { type: "tool-computer_share_file", toolCallId: "sf5", state: "input-available", input: { path: "videos/Big Buck Bunny (full film) [YE7VzlLtp-4].mp4" } },
    ], at(-42), "google/gemini-3-flash"),
  ],
  dm_juno_atlas: [
    msg("x1", "dm_juno_atlas", { type: "bot", botId: "b_juno" }, [text("The person I am chatting with picked you to answer this (Botyard passed it on):\n\n@Atlas do both rollbacks have the same cause?")], at(4.6)),
    msg("x2", "dm_juno_atlas", { type: "bot", botId: "b_atlas" }, [text("Yes. Both came from the **retry change** in `harbor-common` 2.3.1: it retried non-idempotent POSTs. Pinning 2.3.0 fixed both services.")], at(5), "anthropic/claude-sonnet-5.5"),
  ],
  c_digest: [
    msg("d0", "c_digest", { type: "system" }, [text("Hacker News Bot was just created. It starts by asking what it is for.")], at(6)),
    msg("d1", "c_digest", { type: "bot", botId: "b_digest" }, [
      text("Hi! Going by my name, I'd guess you want me to keep an eye on Hacker News for you. Tell me which of these is closest and I'll take it from there."),
      {
        type: "tool-offer_choices", toolCallId: "ch1", state: "output-available",
        input: {
          question: "What should I send you?",
          options: [
            { label: "A digest of the top stories each morning", detail: "Five to ten links with a line on each" },
            { label: "Alerts when a topic comes up", detail: "You tell me the topics; I only write when something matches" },
            { label: "A weekly summary", detail: "The week's biggest threads, on Fridays" },
            { label: "Answers on demand", detail: "I look things up when you ask" },
          ],
        },
        output: { shown: true },
      },
    ], at(7), "anthropic/claude-haiku-5.5"),
  ],
  c_atlas: [
    { ...msg("m1", "c_atlas", user, [text("Can you check whether the retry fix on `harbor-api` actually passes the flaky webhook tests? If it does, send Dana a short note.")], at(2)), pinned: true },
    msg(
      "m2",
      "c_atlas",
      b("b_atlas"),
      [
        { type: "step-start" },
        { type: "reasoning", text: "The user wants the webhook suite run a few times on the fix branch. Run it three times to catch flakiness, then read the retry code to explain why it passes.", state: "done" },
        text("On it. I'll pull the branch onto my computer and run just the webhook suite three times to shake out flakiness."),
        {
          type: "tool-computer_exec",
          toolCallId: "t1",
          state: "output-available",
          input: { command: "git checkout fix/webhook-retry && pnpm test webhooks --repeat 3" },
          output: { stdout: testOutput, stderr: "", exitCode: 0, timedOut: false, durationMs: 38_200 },
        },
        { type: "step-start" },
        sealedReasoning(),
        {
          type: "tool-computer_read_file",
          toolCallId: "t2",
          state: "output-available",
          input: { path: "src/webhooks/retry.ts" },
          output: { path: "src/webhooks/retry.ts", content: "export async function retryDelivery(…) { … }", bytes: 3412, truncated: false },
        },
        { type: "step-start" },
        sealedReasoning(),
        text(
          "All three runs pass. The fix backs off with **jitter** and keys retries on the delivery id, so duplicates now replay the stored response instead of re-running:\n\n- `retry.ts` uses exponential backoff capped at 30s\n- the idempotency key is `dlv:<deliveryId>`\n\nI've asked Juno to confirm staging picks it up.",
        ),
        {
          type: "tool-message_bot",
          toolCallId: "t3",
          state: "output-available",
          input: { bot: "Juno", message: "Can you confirm staging is on the fix/webhook-retry build?" },
          output: { botId: "b_juno", botName: "Juno", conversationId: "c_juno", reply: "Yes, staging runs it." },
        },
        { type: "tool-load_skill", toolCallId: "t4", state: "output-available", input: { name: "Gmail" }, output: { ok: true } },
      ],
      at(2.5),
      "anthropic/claude-sonnet-5.5",
    ),
    msg(
      "m3",
      "c_atlas",
      b("b_atlas"),
      [
        text("Juno confirmed staging is on the new build. Here's the note for Dana — it needs your OK before it goes out."),
        {
          type: "tool-mcp_gmail__send_message",
          toolCallId: "t5",
          state: "approval-requested",
          input: {
            to: "dana@harborlabs.dev",
            subject: "Webhook retry fix verified",
            body: "Hi Dana — the retry fix on harbor-api passed the webhook suite three runs in a row and is live on staging. Safe to schedule for Thursday's release.",
          },
          approval: { id: "ap1" },
        },
      ],
      at(6),
      "anthropic/claude-sonnet-5.5",
    ),
  ],
  g_launch: [
    {
      ...msg(
        "g0",
        "g_launch",
        user,
        [text("Here's the tracker screenshot from the old dashboard."), { type: "file", mediaType: "image/png", filename: "tracker.png", url: "http://10.255.255.1/probe.png" }],
        at(199),
      ),
      userId: "u_sam",
    },
    msg("g1", "g_launch", user, [text("@Wren draft the v2.4 release notes. @Atlas give Wren the list of merged PRs since v2.3. @Juno confirm what actually shipped to production.")], at(200)),
    msg(
      "g2",
      "g_launch",
      b("b_atlas"),
      [
        text("@Wren 14 PRs merged since v2.3. The three worth leading with: webhook retry with idempotent replay, computer snapshots to object storage, and the model fallback chain."),
        { type: "tool-message_bot", toolCallId: "gt1", state: "output-available", input: { bot: "Wren", message: "Full PR list (14 items)" }, output: { botId: "b_wren", botName: "Wren", conversationId: "c_wren", reply: "Got it." } },
      ],
      at(202),
      "anthropic/claude-sonnet-5.5",
    ),
    msg("g3", "g_launch", b("b_juno"), [text('@Atlas one correction: the snapshot change is behind a flag in production and not on by default yet. @Wren list it under "Preview", not "New".')], at(203), "openai/gpt-6-mini"),
    msg(
      "g4",
      "g_launch",
      b("b_wren"),
      [text("Thanks both. Draft is below — snapshots moved to Preview per Juno."), { type: "file", mediaType: "text/markdown", filename: "release-notes-v2.4.md", url: "data:text/markdown,%23%20v2.4" }],
      at(205),
      "openrouter/auto",
    ),
    msg("g5", "g_launch", { type: "system" }, [text("The bots are waiting for you before they continue.")], at(205)),
  ],
  g_support: [
    msg("s1", "g_support", user, [text("Anything new in the queue?")], at(-2950)),
    msg("s2", "g_support", b("b_pike"), [text("Six new tickets, all billing. One looks like a failed webhook delivery — escalated to @Juno.")], at(-2900), "google/gemini-3-flash"),
  ],
};

/** The email Atlas is waiting to send in Ada's chat. */
const pendingEmail: PendingApprovalItem = {
  kind: "tool_approval", generation: 1, conversationId: "c_atlas", conversationKind: "direct", conversationTitle: "Atlas", messageId: "m3",
  botId: "b_atlas", botName: "Atlas", requestedAt: at(6),
  calls: [{ toolCallId: "t5", approvalId: "ap1", approvalHash: "fixture", toolName: "mcp_gmail__send_message", summary: "Use send_message from gmail" }],
};

const routines: Routine[] = [
  { id: "r1", name: "Morning brief", botId: "b_atlas", prompt: "Summarise overnight activity.", trigger: { type: "schedule", cron: "0 8 * * 1-5", timezone: "UTC" }, enabled: true, nextRunAt: at(1300), createdAt: 0, updatedAt: 0, createdBy: "u_ada", lastRunAt: at(-160), lastRunStatus: "succeeded" },
  { id: "r2", name: "Competitor watch", botId: "b_atlas", prompt: "Read {{payload}}", trigger: { type: "webhook", endpointId: "rss-watch" }, enabled: true, createdAt: 0, updatedAt: 0, createdBy: "u_ada", lastRunAt: at(-1500), lastRunStatus: "failed" },
  { id: "r3", name: "Mo's standup notes", botId: "b_juno", prompt: "Collect what I did yesterday.", trigger: { type: "schedule", cron: "30 8 * * 1-5", timezone: "UTC" }, enabled: true, createdAt: 0, updatedAt: 0, createdBy: "u_mo", lastRunAt: at(-130), lastRunStatus: "succeeded" },
  { id: "r4", name: "Sam's weekly report", botId: "b_wren", prompt: "", trigger: { type: "manual" }, enabled: false, createdAt: 0, updatedAt: 0, createdBy: "u_sam", lastRunAt: at(-3000), lastRunStatus: "failed" },
];
/** Routines and endpoints are their creator's: members get only their own (admins everyone's). */
const ownedFor = <T extends { createdBy?: string }>(items: T[]) => (isMember() ? items.filter((i) => i.createdBy === viewer().id) : items);
const runsFor = (routine: Routine): RoutineRun[] => {
  const others = !isMember() && routine.createdBy !== viewer().id;
  return [0, 1, 2].map((i) => ({
    id: `run_${routine.id}_${i}`, routineId: routine.id, botId: routine.botId, status: i === 2 ? "failed" : "succeeded", trigger: "schedule", dedupeKey: `k${i}`,
    queuedAt: at(-160 - i * 1440), startedAt: at(-160 - i * 1440), finishedAt: at(-158 - i * 1440),
    // An admin gets someone else's runs as metadata only.
    ...(others ? {} : { conversationId: `run_conv_${i}`, resultPreview: i === 2 ? undefined : "Three items need attention today." }),
    ...(i === 2 ? { error: "The bot's computer did not start in time." } : {}),
  }));
};
const endpoints: PublicWebhookEndpoint[] = [
  {
    id: "rss-watch", name: "Competitor RSS", url: `${location.origin}/hooks/rss-watch`, hasSecret: true, enabled: true, maxAttempts: 5, createdAt: at(-9000), updatedAt: at(-9000), createdBy: "u_ada",
    signature: { scheme: "hmac-sha256", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "r2" },
  },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A short fake reply in the AI SDK UI message stream format. */
function chatStream(): Response {
  const id = `live_${Date.now()}`;
  const words = "Got it. This is a fixture reply streamed in the AI SDK UI message format, so you can try the composer, the stop button and auto-scroll without a server.".split(" ");
  const chunks: unknown[] = [
    { type: "start", messageId: id, messageMetadata: streamMeta({ botId: "b_atlas", model: "anthropic/claude-sonnet-5.5", provider: "p_or", createdAt: Date.now() }) },
    { type: "start-step" },
    { type: "text-start", id: "t" },
    ...words.map((w, i) => ({ type: "text-delta", id: "t", delta: (i ? " " : "") + w })),
    { type: "text-end", id: "t" },
    { type: "finish-step" },
    { type: "finish" },
  ];
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      await new Promise((r) => setTimeout(r, 60));
      if (i < chunks.length) c.enqueue(enc.encode(`data: ${JSON.stringify(chunks[i++])}\n\n`));
      else {
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      }
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
}

/** A single rendered browser frame in the binary `application/vnd.botyard.frames` format, kept open for screenshots. */
async function fixtureBrowserStream(): Promise<Response> {
  const w = 960;
  const h = 540;
  let jpeg = new Uint8Array(0);
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#f8fafc";
      ctx.fillRect(0, 0, w, h);
      // Top bar
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, w, 52);
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "600 16px system-ui, sans-serif";
      ctx.fillText("harborlabs / harbor-api", 28, 32);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "13px ui-monospace, monospace";
      ctx.fillText("fix/webhook-retry", 240, 32);
      // PR card
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#e2e8f0";
      ctx.lineWidth = 1;
      ctx.fillRect(28, 76, w - 56, 148);
      ctx.strokeRect(28, 76, w - 56, 148);
      ctx.fillStyle = "#0f172a";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.fillText("Fix webhook retry backoff and idempotency keys #418", 52, 118);
      ctx.fillStyle = "#0b7a5f";
      ctx.fillRect(52, 136, 98, 26);
      ctx.fillStyle = "#ffffff";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText("All 77 passed", 62, 154);
      ctx.fillStyle = "#475569";
      ctx.font = "14px system-ui, sans-serif";
      ctx.fillText("3 repeated runs verified on staging · exponential backoff capped at 30s", 166, 154);
      ctx.fillStyle = "#64748b";
      ctx.font = "13px ui-monospace, monospace";
      ctx.fillText("src/webhooks/retry.ts   +48  -19", 52, 196);
      // Checks panel
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(28, 244, w - 56, 264);
      ctx.strokeRect(28, 244, w - 56, 264);
      ctx.fillStyle = "#0f172a";
      ctx.font = "600 15px system-ui, sans-serif";
      ctx.fillText("Test suite output", 52, 278);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(52, 294, w - 104, 190);
      ctx.fillStyle = "#34d399";
      ctx.font = "13px ui-monospace, monospace";
      const lines = [
        "$ pnpm test webhooks --repeat 3",
        "✓ webhooks/signature.test.ts (12 tests) 142ms",
        "✓ webhooks/idempotency.test.ts (9 tests) 98ms",
        "✓ webhooks/retry.test.ts (14 tests)  run 1 of 3",
        "✓ webhooks/retry.test.ts (14 tests)  run 2 of 3",
        "✓ webhooks/retry.test.ts (14 tests)  run 3 of 3",
        "Test Files  5 passed (5) · Tests  77 passed (77)",
      ];
      lines.forEach((line, idx) => {
        ctx.fillStyle = idx === 0 ? "#cbd5e1" : "#34d399";
        ctx.fillText(line, 68, 326 + idx * 23);
      });
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
      if (blob) jpeg = new Uint8Array(await blob.arrayBuffer());
    }
  }
  const headerBytes = new TextEncoder().encode(
    JSON.stringify({
      seq: 1,
      w,
      h,
      ts: Date.now(),
      mode: "watch",
      url: "https://github.com/harborlabs/harbor-api/pull/418",
      origin: "https://github.com",
      title: "Fix webhook retry backoff · Pull Request #418",
    }),
  );
  const frame = new Uint8Array(8 + headerBytes.byteLength + jpeg.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, headerBytes.byteLength, false);
  frame.set(headerBytes, 4);
  view.setUint32(4 + headerBytes.byteLength, jpeg.byteLength, false);
  frame.set(jpeg, 8 + headerBytes.byteLength);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame);
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/vnd.botyard.frames" } });
}

const isMember = () => options().as === "member";
const streamMeta = (meta: Record<string, unknown>) => (isMember() ? forMemberStreamMetadata(meta) : meta);
/** Archive state in this tab, seeded from `archive=`; archive/restore change it until reload. */
let archivedState: Map<string, NonNullable<Bot["archived"]>> | undefined;
function archiveState() {
  if (archivedState) return archivedState;
  const DAY = 86_400_000;
  const mark = (days: number, by = "u_ada", byName = "Ada Okafor") => {
    const at = Date.now() - days * DAY;
    return { at, by, byName, purgeAt: at + BOT_ARCHIVE_RETENTION_MS };
  };
  archivedState = new Map((options().archive ?? []).map((id) => [id, mark(3)] as const));
  if (options().archive) {
    archivedState.set("b_quill", mark(3));
    archivedState.set("b_moss", mark(26, "u_sam", "Sam Reyes"));
  }
  return archivedState;
}
const archivedExtras = (): Bot[] =>
  options().archive
    ? [
        { ...bot("b_quill", "Quill", "Drafts", "#B3366B", "diamond", "anthropic/claude-haiku-5.5"), createdBy: "u_ada" },
        { ...bot("b_moss", "Moss", "Data pulls", "#7A6A12", "bars", "openai/gpt-6-mini"), createdBy: "u_sam" },
      ]
    : [];
const withArchive = (b: Bot): Bot => {
  const a = archiveState().get(b.id);
  const { archived: _gone, ...rest } = b;
  return a ? { ...rest, archived: a } : rest;
};
const createdBots: Bot[] = [];
const botOverrides = new Map<string, Partial<Bot>>();
const createdChats: Conversation[] = [];
const defaultFixtureProviders = (): PublicProvider[] => [
  {
    id: "p_or",
    name: "OpenRouter",
    kind: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    headers: {},
    hasApiKey: true,
    openrouter: { zdr: true, dataCollection: "deny" },
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
  { id: "p_ant", name: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", headers: {}, hasApiKey: true, createdAt: at(-20_000), updatedAt: at(-20_000) },
  { id: "p_oai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", headers: {}, hasApiKey: true, createdAt: at(-20_000), updatedAt: at(-20_000) },
  { id: "p_local", name: "Workshop server", kind: "openai-compatible", baseUrl: "http://workshop.internal:11434/v1", headers: {}, hasApiKey: false, createdAt: at(-20_000), updatedAt: at(-20_000) },
];
let fixtureProviders: PublicProvider[] = defaultFixtureProviders();
const pendingOpenRouterStates = new Map<string, { providerId?: string }>();
const defaultFixtureProfiles = (): ModelProfile[] => [
  {
    id: "pf_or_sonnet",
    label: "Claude Sonnet 4.6",
    provider: "p_or",
    model: "anthropic/claude-sonnet-4.6",
    tier: "medium",
    contextTokens: 200_000,
    workingTokens: 150_000,
    maxOutputTokens: 16_384,
    supports: { tools: true, images: true, reasoning: true },
    effort: "medium",
    enabled: true,
    notes: "",
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
  {
    id: "pf_opus",
    label: "Claude Opus 5.6",
    provider: "p_ant",
    model: "claude-opus-5-6",
    tier: "large",
    contextTokens: 1_000_000,
    workingTokens: 200_000,
    maxOutputTokens: 64_000,
    supports: { tools: true, images: true, reasoning: true },
    effort: "high",
    enabled: true,
    notes: "",
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
  {
    id: "pf_mini",
    label: "GPT-5.4 mini",
    provider: "p_oai",
    model: "gpt-5.4-mini",
    tier: "small",
    contextTokens: 1_000_000,
    supports: { tools: true, images: true, reasoning: false },
    enabled: true,
    notes: "",
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
  {
    id: "pf_astra",
    label: "GPT-6.2 Astra",
    provider: "p_oai",
    model: "gpt-6.2-astra",
    tier: "large",
    contextTokens: 1_050_000,
    workingTokens: 200_000,
    supports: { tools: true, images: true, reasoning: true },
    price: { inputPerMTok: 6, outputPerMTok: 30, cacheReadPerMTok: 0.3 },
    enabled: true,
    notes: "",
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
  {
    id: "pf_local",
    label: "Qwen (workshop)",
    provider: "p_local",
    model: "qwen3-coder:30b",
    tier: "small",
    contextTokens: 128_000,
    supports: { tools: true, images: false, reasoning: false },
    enabled: true,
    notes: "",
    createdAt: at(-20_000),
    updatedAt: at(-20_000),
  },
];
let fixtureProfiles: ModelProfile[] = defaultFixtureProfiles();
const fixtureProviderModels: Record<string, ProviderModel[]> = {
  p_or: [
    {
      id: "anthropic/claude-sonnet-5.6",
      name: "Claude Sonnet 5.6",
      contextLength: 1_000_000,
      workingTokens: 200_000,
      maxOutputTokens: 64_000,
      supports: { tools: true, images: true, reasoning: true },
      price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
    },
    {
      id: "anthropic/claude-opus-5.6",
      name: "Claude Opus 5.6",
      contextLength: 1_000_000,
      workingTokens: 200_000,
      maxOutputTokens: 64_000,
      supports: { tools: true, images: true, reasoning: true },
      price: { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
    },
    {
      id: "openai/gpt-6-luna",
      name: "GPT-6 Luna",
      contextLength: 1_050_000,
      workingTokens: 200_000,
      maxOutputTokens: 32_000,
      supports: { tools: true, images: true, reasoning: false },
      price: { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01 },
    },
    {
      id: "anthropic/claude-sonnet-4.6",
      name: "Claude Sonnet 4.6",
      contextLength: 200_000,
      workingTokens: 200_000,
      maxOutputTokens: 16_384,
      supports: { tools: true, images: true, reasoning: true },
      price: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 },
      retiresAt: Date.UTC(2027, 0, 28),
    },
  ],
  p_ant: [
    { id: "claude-opus-5-6", name: "Claude Opus 5.6", contextLength: 1_000_000, workingTokens: 200_000, maxOutputTokens: 64_000, supports: { tools: true, images: true, reasoning: true } },
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", contextLength: 1_000_000, workingTokens: 200_000, maxOutputTokens: 64_000, supports: { tools: true, images: true, reasoning: true } },
  ],
  p_oai: [
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", contextLength: 1_050_000, workingTokens: 200_000, maxOutputTokens: 32_000, supports: { tools: true, images: true, reasoning: true } },
    { id: "gpt-6-luna", name: "GPT-6 Luna", contextLength: 1_050_000, workingTokens: 200_000, maxOutputTokens: 32_000, supports: { tools: true, images: true, reasoning: false } },
  ],
  p_local: [
    { id: "qwen3-coder:30b", name: "Qwen 3 Coder 30B", contextLength: 128_000, workingTokens: 128_000, supports: { tools: true, images: false, reasoning: false } },
  ],
};
const chatsFor = () => options().empty ? createdChats : [...fixtureConversations, ...createdChats];
const botsFor = () => (options().empty ? createdBots : [...fixtureBots, ...archivedExtras(), ...createdBots])
  .map((b) => (b.id === "b_atlas" && options().computer === "none" ? { ...b, computer: { ...b.computer, enabled: false } } : b))
  .map((b) => ({ ...b, ...botOverrides.get(b.id) }))
  .map(withArchive).map((b) => (isMember() ? (forMemberBot(b) as Bot) : b));
/** A message sent while a bot was answering (PROTOCOL.md §15), as the messages route lists it. */
const waitingFor = (id: string, textOf = "Use the staging numbers, not production."): Message => ({
  ...msg(`wait_${id}`, id, user, [text(textOf)], Date.now()),
  userId: viewer().id,
  parts: [text(textOf), { type: "data-botyard-client-id", data: `c_${id}` }, { type: "data-botyard-waiting", data: { mode: "steer", addressed: [] } }],
});
const messagesFor = (id: string) => (fixtureMessages[id] ?? []).map((m) => (isMember() ? forMemberMessage(m) : m));
const checkpointsFor = (id: string) =>
  (fixtureCheckpoints[id] ?? []).map((cp) => (isMember() ? forMemberCheckpoint(cp) : cp));
const forbidden = () => json({ error: { code: "forbidden", message: "Only an admin can do this." } }, 403);

const computerOverrides = new Map<string, Partial<Computer>>();
const routineOverrides = new Map<string, Partial<Routine>>();
const routinesFor = (): Routine[] => routines.map((r) => ({ ...r, ...routineOverrides.get(r.id) }));
const computersFor = (): Computer[] => {
  const mode = options().computer;
  return fixtureComputers().map((c) => {
    const modePatch: Partial<Computer> =
      c.botId === "b_atlas" && mode && mode !== "none"
        ? mode === "failed"
          ? { state: "failed", leases: [], error: "The computer ran out of disk space while booting." }
          : { state: mode, leases: [] }
        : {};
    return { ...c, ...modePatch, ...computerOverrides.get(c.id) };
  });
};
const readChats = new Set<string>();
const unreadCounts: Record<string, number> = { c_atlas: 2, c_juno: 1, g_launch: 3 };

export async function fixtureFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin);
  const method = (init?.method ?? "GET").toUpperCase();
  const p = url.pathname;
  let m: RegExpMatchArray | null;
  await new Promise((r) => setTimeout(r, 80));

  const opts = options();
  if (p === "/api/auth/config") return json({ setupRequired: opts.auth === "setup", local: { enabled: true }, oidc: { enabled: opts.sso, name: "Pocket ID" } });
  if (p === "/api/auth/login" || p === "/api/auth/setup") {
    sessionStorage.setItem(OPTIONS, JSON.stringify({ ...opts, auth: "signed-in" }));
    return json({ token: "fixture-token", expiresAt: Date.now() + 86_400_000, user: viewer() });
  }
  if (opts.auth !== "signed-in" && p.startsWith("/api/")) return json({ error: { code: "unauthorized", message: "Sign in to continue." } }, 401);
  if (p === "/api/auth/me") return json(viewer());
  // A player or download link loads a shared file from the page's own server, past this fake. Ask the same place whether the file is there.
  if (/^\/api\/conversations\/[^/]+\/files\/[^/]+$/.test(p)) return fetch(input, init);
  if ((m = p.match(/^\/api\/(?:auth\/me|users\/([^/]+))\/picture$/))) {
    const user = m[1] ? fixtureUsers.find((u) => u.id === m![1]) : viewer();
    if (m[1] && isMember()) return forbidden();
    if (!user) return json({ error: { code: "not_found", message: "User not found" } }, 404);
    if (method === "PUT" && init?.body instanceof Blob) {
      pictures.set(user.id, init.body);
      user.picture = pictureOf(init.body, `pic_${Date.now()}`);
      return json(user);
    }
    if (method === "DELETE") {
      pictures.delete(user.id);
      delete user.picture;
      return json(user);
    }
    const blob = pictures.get(user.id);
    return blob ? new Response(blob, { headers: { "Content-Type": blob.type } }) : json({ error: { code: "not_found", message: "Picture not found" } }, 404);
  }
  if (p === "/api/auth/logout") {
    sessionStorage.setItem(OPTIONS, JSON.stringify({ ...opts, auth: "signed-out" }));
    return json({ ok: true });
  }
  if (p === "/api/users") return isMember() ? forbidden() : json({ items: fixtureUsers });
  const fail = (section: string) => opts.fail?.includes(section) ?? false;
  const failError = (section: string) => json({ error: { code: "internal", message: `The server could not load ${section}.` } }, 500);
  if (p === "/api/approvals") return fail("approvals") ? failError("approvals") : json({ items: opts.empty || isMember() ? [] : [pendingEmail] });
  if (p === "/api/notifications/channels") return fail("notifications") ? failError("notification settings") : json({ items: [] });
  if (p === "/api/events") return new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "text/event-stream" } });
  if (p === "/api/chat" && method === "POST") {
    const sent = JSON.parse(String(init?.body ?? "{}")) as { id?: string; detached?: boolean; message?: { parts?: { text?: string }[] } };
    if (sent.detached) return json({ waiting: waitingFor(sent.id ?? "c_atlas", sent.message?.parts?.[0]?.text) }, 202);
    return chatStream();
  }
  if (p === "/api/bots" && method === "POST") {
    const input = BotInput.parse(JSON.parse(String(init?.body)));
    const stamp = Date.now();
    const created = Bot.parse({
      color: "#6D4AD9", glyph: "circle", computer: computer(),
      ...input, id: crypto.randomUUID(), createdBy: viewer().id, createdAt: stamp, updatedAt: stamp,
      setup: { state: "pending", purpose: "", revision: 0 },
    });
    createdBots.push(created);
    return json(isMember() ? forMemberBot(created) : created, 201);
  }
  if (p === "/api/bots") return json({ items: botsFor() });
  if ((m = p.match(/^\/api\/memory\/(user|workspace|bots\/([^/]+))$/)) && method === "GET") {
    const scope = m[1] === "user" || m[1] === "workspace" ? m[1] : "bot";
    const owner = scope === "bot" ? botsFor().find((b) => b.id === decodeURIComponent(m![2]!)) : undefined;
    const all = fixtureMemory.filter((e) => e.scope === scope && (scope !== "bot" || e.botId === owner?.id) && (scope !== "user" || e.ownerId === viewer().id));
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const tag = (url.searchParams.get("tag") ?? "").toLowerCase();
    const items = all
      .filter((e) => (!q || [e.title, e.content, ...e.tags].some((t) => t.toLowerCase().includes(q))) && (!tag || e.tags.some((t) => t.toLowerCase() === tag)) && (!url.searchParams.has("pinned") || e.pinned))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .slice(0, Number(url.searchParams.get("limit") ?? 100));
    const canEdit = scope === "user" || (scope === "workspace" ? !isMember() : !!owner && !owner.archived && (!isMember() || owner.createdBy === viewer().id));
    return json({ items, canEdit, usage: { entries: all.length, maxEntries: 100, bytes: all.reduce((n, e) => n + e.title.length + e.content.length, 0), maxBytes: 131_072 } });
  }
  if ((m = p.match(/^\/api\/bots\/([^/]+)\/(archive|restore)$/)) && method === "POST") {
    const id = m[1]!;
    if (m[2] === "archive") {
      const at = Date.now();
      archiveState().set(id, { at, by: viewer().id, byName: viewer().name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS });
    } else archiveState().delete(id);
    const b = botsFor().find((x) => x.id === id);
    return b ? json(b) : json({ error: { code: "not_found", message: "That bot doesn't exist." } }, 404);
  }
  if ((m = p.match(/^\/api\/bots\/([^/]+)\/computer\/start$/)) && method === "POST") {
    const botId = m[1]!;
    const existing = computersFor().find((c) => c.botId === botId);
    const id = existing?.id ?? `k_${botId}`;
    const patch: Partial<Computer> = { state: "ready", startedAt: Date.now(), updatedAt: Date.now() };
    computerOverrides.set(id, { ...computerOverrides.get(id), ...patch });
    const started = existing ? { ...existing, ...patch } : comp(id, botId, `${botId}-01`, "ready", { startedAt: Date.now() });
    return json(isMember() ? forMemberComputer(started) : started);
  }
  if ((m = p.match(/^\/api\/bots\/([^/]+)$/)) && method === "PATCH") {
    const id = m[1]!;
    const current = botsFor().find((x) => x.id === id);
    if (!current) return json({ error: { code: "not_found", message: "That bot doesn't exist." } }, 404);
    const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<Bot>;
    if (typeof patch.name === "string") {
      const taken = botsFor().find((x) => x.id !== id && x.name.toLowerCase() === patch.name!.trim().toLowerCase());
      if (taken) return json({ error: { code: "conflict", message: `A bot named ${taken.name} already exists.` } }, 409);
    }
    const nextPatch: Partial<Bot> = { ...botOverrides.get(id), ...patch, updatedAt: Date.now() };
    botOverrides.set(id, nextPatch);
    const saved = botsFor().find((x) => x.id === id)!;
    return json(saved);
  }
  if ((m = p.match(/^\/api\/bots\/([^/]+)$/))) {
    const b = botsFor().find((x) => x.id === m![1]);
    return b ? json(b) : json({ error: { code: "not_found", message: "That bot doesn't exist." } }, 404);
  }
  if (p === "/api/computers") return fail("computers") ? failError("computers") : json({ items: opts.empty ? [] : isMember() ? computersFor().map(forMemberComputer) : computersFor() });
  if (p === "/api/computers/events") return json({ items: [] });
  if ((m = p.match(/^\/api\/computers\/([^/]+)\/backups$/))) {
    const image = "alpine-chromium:4289d0616f29e794dde9821c03bb18d039b84683a8bbefa856ebbd542e30f794";
    return json({ configured: true, retentionDays: 7, items: [{ id: "bak_01fixture", computerId: m[1], at: at(-2 * 24 * 60), image, bytes: 2_147_483_648, storedBytes: 412_000_000 }] });
  }
  if ((m = p.match(/^\/api\/computers\/([^/]+)\/backups\/([^/]+)\/restore$/)) && method === "POST") {
    const c = computersFor().find((x) => x.id === m![1]);
    if (!c) return json({ error: { code: "not_found", message: "No such computer." } }, 404);
    const owner = fixtureBots.find((x) => x.id === c.botId)?.createdBy;
    if (isMember() && owner !== viewer().id) return json({ error: { code: "not_owner", message: "Only the bot's creator or an admin can restore a backup." } }, 403);
    if (c.state !== "stopped" && c.state !== "failed") return json({ error: { code: "leased", message: "Stop the computer before restoring a backup." } }, 409);
    const patch: Partial<Computer> = {
      state: "stopped",
      lastSnapshot: { key: `computers/${c.id}/disk-${m[2]}.img`, at: Date.now(), bytes: 2_147_483_648, storedBytes: 412_000_000 },
      updatedAt: Date.now(),
    };
    computerOverrides.set(c.id, { ...computerOverrides.get(c.id), ...patch });
    const restored = { ...c, ...patch };
    return json(isMember() ? forMemberComputer(restored) : restored);
  }
  if ((m = p.match(/^\/api\/computers\/([^/]+)\/update$/)) && method === "POST") {
    const c = computersFor().find((x) => x.id === m![1]);
    if (!c) return json({ error: { code: "not_found", message: "No such computer." } }, 404);
    const force = (JSON.parse(String(init?.body ?? "{}")) as { force?: boolean }).force === true;
    const owner = fixtureBots.find((x) => x.id === c.botId)?.createdBy;
    if (force && isMember() && owner !== viewer().id) return json({ error: { code: "not_owner", message: "Only the bot's creator or an admin can force an update." } }, 403);
    if (c.leases.length && !force) return json({ error: { code: "leased", message: "The computer is in use." } }, 409);
    if (c.state === "stopped" || c.state === "failed") return json({ outcome: "next-boot", computer: isMember() ? forMemberComputer(c) : c });
    if (!c.updateAvailable) return json({ outcome: "current", computer: isMember() ? forMemberComputer(c) : c });
    const stamp = Date.now();
    const backup = { id: `bak_${stamp}`, computerId: c.id, at: stamp, image: c.image, bytes: 2_147_483_648, storedBytes: 412_000_000 };
    const patch: Partial<Computer> = {
      state: "idle",
      leases: [],
      updateAvailable: false,
      image: "alpine-chromium:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      updatedAt: stamp,
    };
    computerOverrides.set(c.id, { ...computerOverrides.get(c.id), ...patch });
    const updated = { ...c, ...patch };
    return json({ outcome: "updated", computer: isMember() ? forMemberComputer(updated) : updated, backup });
  }
  if ((m = p.match(/^\/api\/computers\/([^/]+)\/stop$/))) {
    const c = computersFor().find((x) => x.id === m![1]);
    const force = (JSON.parse(String(init?.body ?? "{}")) as { force?: boolean }).force === true;
    if (c && c.leases.length && !force) return json({ error: { code: "leased", message: "The computer is in use." } }, 409);
    if (!c) return json({ error: { code: "not_found", message: "No such computer." } }, 404);
    const patch: Partial<Computer> = { state: "stopped", leases: [] };
    computerOverrides.set(c.id, { ...computerOverrides.get(c.id), ...patch });
    const stopped = { ...c, ...patch };
    return json(isMember() ? forMemberComputer(stopped) : stopped);
  }
  if (p === "/api/coordinator/policy") return json({ maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120, autoUpdateIdle: true, autoUpdateMaxDiskMiB: 2048 });
  if (p === "/api/providers" || p.startsWith("/api/providers/") || p.startsWith("/api/models/")) {
    if (isMember()) return forbidden();
    if (opts.empty && ["/api/providers", "/api/models/profiles", "/api/models/policies"].includes(p)) return json({ items: [] });
    if (p === "/api/providers" && method === "GET") return json({ items: fixtureProviders });
    if (p === "/api/providers" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const stamp = Date.now();
      const created: PublicProvider = {
        id: `p_${stamp}`,
        name: String(body.name ?? "Provider"),
        kind: (body.kind as PublicProvider["kind"]) ?? "openrouter",
        baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
        headers: (body.headers as Record<string, string>) ?? {},
        hasApiKey: Boolean(body.apiKey),
        ...(body.openrouter ? { openrouter: body.openrouter as PublicProvider["openrouter"] } : {}),
        createdAt: stamp,
        updatedAt: stamp,
      };
      fixtureProviders = [...fixtureProviders, created];
      return json(created, 201);
    }
    if (p === "/api/providers/openrouter/connect" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { providerId?: string };
      const state = `or_fixture_${Date.now()}`;
      pendingOpenRouterStates.set(state, { providerId: body.providerId });
      return json({
        url: "https://openrouter.ai/auth?callback_url=https://openrouter.ai/auth/code&code_challenge=fixture",
        state,
        mode: "code",
        expiresAt: Date.now() + 10 * 60_000,
      });
    }
    if (p === "/api/providers/openrouter/connect/finish" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { state?: string; code?: string };
      if (!body.code || body.code.trim().toLowerCase() === "bad") {
        return json({ error: { code: "invalid_code", message: "OpenRouter didn't accept that code. Check that you copied all of it." } }, 400);
      }
      const pending = body.state ? pendingOpenRouterStates.get(body.state) : undefined;
      if (body.state) pendingOpenRouterStates.delete(body.state);
      const stamp = Date.now();
      if (pending?.providerId) {
        fixtureProviders = fixtureProviders.map((prov) => (prov.id === pending.providerId ? { ...prov, hasApiKey: true, updatedAt: stamp } : prov));
        const updated = fixtureProviders.find((prov) => prov.id === pending.providerId);
        if (updated) return json(updated);
      }
      const created: PublicProvider = {
        id: `p_or_${stamp}`,
        name: "OpenRouter",
        kind: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        headers: {},
        hasApiKey: true,
        createdAt: stamp,
        updatedAt: stamp,
      };
      fixtureProviders = [...fixtureProviders, created];
      return json(created);
    }
    if ((m = p.match(/^\/api\/providers\/([^/]+)\/test$/)) && method === "POST") {
      const id = m[1]!;
      const results: Record<string, ProviderTestResult> = {
        p_or: {
          ok: true,
          code: "ok",
          message: "Connected. The key works and 4 models are available.",
          latencyMs: 142,
          key: { usedUsd: 25.5, limitUsd: 100, limitReset: "monthly", expiresAt: Date.UTC(2027, 11, 31) },
        },
        p_ant: { ok: true, code: "key_limited", message: "The key works, but it isn't allowed to list models.", latencyMs: 118 },
        p_oai: { ok: false, code: "no_credit", message: "This OpenAI account has no credit left.", latencyMs: 96 },
        p_local: { ok: true, code: "key_not_checked", message: "Connected, and 1 model is available. This server also answers without a key, so the saved key wasn't checked.", latencyMs: 18 },
      };
      return json(
        results[id] ?? {
          ok: true,
          code: "ok",
          message: "Connected. The key works and 4 models are available.",
          latencyMs: 120,
          key: { usedUsd: 25.5 },
        },
      );
    }
    if ((m = p.match(/^\/api\/providers\/([^/]+)\/models$/)) && method === "GET") {
      const id = m[1]!;
      const prov = fixtureProviders.find((x) => x.id === id);
      return json({ items: fixtureProviderModels[id] ?? (prov?.kind === "openrouter" ? fixtureProviderModels.p_or : []) });
    }
    if ((m = p.match(/^\/api\/providers\/([^/]+)$/)) && method === "PATCH") {
      const id = m[1]!;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fixtureProviders = fixtureProviders.map((prov) => {
        if (prov.id !== id) return prov;
        const next: PublicProvider = {
          ...prov,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.kind === "string" ? { kind: body.kind as PublicProvider["kind"] } : {}),
          ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
          ...(body.headers ? { headers: body.headers as Record<string, string> } : {}),
          ...(body.apiKey === null ? { hasApiKey: false } : typeof body.apiKey === "string" ? { hasApiKey: true } : {}),
          updatedAt: Date.now(),
        };
        if (body.openrouter === null) delete next.openrouter;
        else if (body.openrouter !== undefined) next.openrouter = body.openrouter as PublicProvider["openrouter"];
        return next;
      });
      const updated = fixtureProviders.find((x) => x.id === id);
      return updated ? json(updated) : json({ error: { code: "not_found", message: "Provider not found." } }, 404);
    }
    if ((m = p.match(/^\/api\/providers\/([^/]+)$/)) && method === "DELETE") {
      fixtureProviders = fixtureProviders.filter((x) => x.id !== m![1]);
      return json({ ok: true });
    }
    if (p === "/api/models/policies") return json({ items: [] });
    if (p === "/api/models/quick-setup" && method === "POST") {
      return json({ profiles: fixtureProfiles, policy: { id: "pol_std", name: "Standard", description: "", tasks: {}, isDefault: true } });
    }
    if (p === "/api/models/profiles" && method === "GET") return json({ items: fixtureProfiles });
    if (p === "/api/models/profiles" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Partial<ModelProfile>;
      const stamp = Date.now();
      const created: ModelProfile = {
        id: `pf_${stamp}`,
        label: body.label ?? "Model",
        provider: body.provider ?? "p_or",
        model: body.model ?? "anthropic/claude-sonnet-5.6",
        tier: body.tier ?? "medium",
        contextTokens: body.contextTokens ?? 128_000,
        ...(body.workingTokens !== undefined ? { workingTokens: body.workingTokens } : {}),
        ...(body.maxOutputTokens !== undefined ? { maxOutputTokens: body.maxOutputTokens } : {}),
        supports: body.supports ?? { tools: true, images: false, reasoning: false },
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.price !== undefined ? { price: body.price } : {}),
        enabled: body.enabled ?? true,
        notes: body.notes ?? "",
        createdAt: stamp,
        updatedAt: stamp,
      };
      fixtureProfiles = [...fixtureProfiles, created];
      return json(created, 201);
    }
    if ((m = p.match(/^\/api\/models\/profiles\/([^/]+)$/)) && method === "PATCH") {
      const id = m[1]!;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fixtureProfiles = fixtureProfiles.map((prof) => {
        if (prof.id !== id) return prof;
        const next: ModelProfile = { ...prof, ...(body as Partial<ModelProfile>), updatedAt: Date.now() };
        if (body.price === null) delete next.price;
        if (body.workingTokens === null) delete next.workingTokens;
        if (body.maxOutputTokens === null) delete next.maxOutputTokens;
        if (body.effort === null) delete next.effort;
        return next;
      });
      const updated = fixtureProfiles.find((x) => x.id === id);
      return updated ? json(updated) : json({ error: { code: "not_found", message: "Profile not found." } }, 404);
    }
  }
  // Usage and the calls behind it: admins only, like on the server.
  if (p === "/api/usage" || p.startsWith("/api/usage/") || p.startsWith("/api/routing/")) {
    if (isMember()) return forbidden();
    if (p === "/api/usage") return json(fixtureUsage(url.searchParams));
    if ((m = p.match(/^\/api\/usage\/subjects\/(user|bot)\/([^/]+)$/))) return json(fixtureUsageSubject(m[1] as "user" | "bot", decodeURIComponent(m[2]!), url.searchParams.get("month") ?? undefined));
    if (p === "/api/routing/decisions") return json(fixtureDecisions(url.searchParams));
  }
  if (p === "/api/conversations" && method === "POST") {
    const input = ConversationInput.parse(JSON.parse(String(init?.body)));
    const ownerId = viewer().id;
    const existing = input.kind === "direct" && chatsFor().find((c) =>
      c.kind === "direct" && c.ownerId === ownerId && c.botIds[0] === input.botIds[0]);
    if (existing) return json(existing);
    const stamp = Date.now();
    const chat: Conversation = {
      id: crypto.randomUUID(), kind: input.kind, ownerId, botIds: input.botIds,
      title: input.title ?? botsFor().find((b) => b.id === input.botIds[0])?.name ?? "",
      maxBotTurns: input.maxBotTurns ?? 3, memberIds: input.memberIds ?? [], createdAt: stamp, updatedAt: stamp,
    };
    createdChats.push(chat);
    return json(chat, 201);
  }
  // Like the server: chats between bots only when asked for.
  if (p === "/api/conversations") {
    const kind = url.searchParams.get("kind");
    const shared = url.searchParams.get("shared") === "1";
    const viewerId = viewer().id;
    const rows = chatsFor().filter((c) => {
      if (kind && c.kind !== kind) return false;
      if (c.kind === "bot-dm") return !shared && kind === "bot-dm" && !isMember();
      return shared ? !c.ownerId : c.ownerId === viewerId || c.memberIds.includes(viewerId);
    }).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
    const offset = Number(url.searchParams.get("cursor") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    return json({
      items: rows.slice(offset, offset + limit).map((c) => ({ ...c, unread: shared || readChats.has(viewerId + ":" + c.id) ? 0 : unreadCounts[c.id] ?? 0 })),
      cursor: offset + limit < rows.length ? String(offset + limit) : undefined,
    });
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/read$/)) && method === "POST") {
    readChats.add(viewer().id + ":" + m[1]);
    return json({ ok: true });
  }
  if (/^\/api\/conversations\/[^/]+\/kickoff$/.test(p)) return json({ started: false });
  // No turn outlives its stream here: Stop finds none and the client drops the stream it is reading.
  if (/^\/api\/conversations\/[^/]+\/turn$/.test(p)) return json({ active: false });
  if (/^\/api\/conversations\/[^/]+\/stop$/.test(p)) return json({ stopped: false });
  if (/^\/api\/conversations\/[^/]+\/voice\/status$/.test(p)) {
    return json({ available: true, transport: "mock", voice: "demo", voices: ["demo"] });
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/browser$/)) && method === "GET") {
    return json({
      conversationId: m[1],
      mode: "watch",
      epoch: 1,
      url: "https://github.com/harborlabs/harbor-api/pull/418",
      origin: "https://github.com",
      title: "Fix webhook retry backoff · Pull Request #418",
      updatedAt: Date.now(),
    });
  }
  if (/^\/api\/conversations\/[^/]+\/browser\/stream$/.test(p) && method === "GET") {
    return fixtureBrowserStream();
  }
  if ((m = p.match(/^\/api\/bots\/([^/]+)\/setup\/restart$/))) {
    const b = fixtureBots.find((x) => x.id === m![1]);
    if (!b) return json({ error: { code: "not_found", message: "That bot doesn't exist." } }, 404);
    Object.assign(b, { instructions: "", setup: { state: "pending", purpose: "", revision: b.setup?.revision ?? 0 }, updatedAt: Date.now() });
    return json(b);
  }
  if (p === "/api/routines") return fail("routines") ? failError("routines") : json({ items: opts.empty ? [] : ownedFor(routinesFor()) });
  if (p === "/api/routines/describe-cron") return json({ valid: true, description: "Every weekday at 08:00", next: [at(1440), at(2880)] });
  if ((m = p.match(/^\/api\/routines\/([^/]+)\/runs$/))) {
    const r = ownedFor(routinesFor()).find((x) => x.id === m![1]);
    return r ? json({ items: runsFor(r) }) : json({ error: { code: "not_found", message: "That routine doesn't exist." } }, 404);
  }
  if ((m = p.match(/^\/api\/routines\/([^/]+)$/)) && method === "PATCH") {
    const id = m[1]!;
    const current = ownedFor(routinesFor()).find((x) => x.id === id);
    if (!current) return json({ error: { code: "not_found", message: "That routine doesn't exist." } }, 404);
    const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<Routine>;
    routineOverrides.set(id, { ...routineOverrides.get(id), ...patch, updatedAt: Date.now() });
    return json(ownedFor(routinesFor()).find((x) => x.id === id)!);
  }
  if ((m = p.match(/^\/api\/routines\/([^/]+)$/))) {
    const r = ownedFor(routinesFor()).find((x) => x.id === m![1]);
    return r ? json(r) : json({ error: { code: "not_found", message: "That routine doesn't exist." } }, 404);
  }
  if (p === "/api/webhooks") return fail("webhooks") ? failError("webhooks") : json({ items: opts.empty ? [] : ownedFor(endpoints) });
  if ((m = p.match(/^\/api\/webhooks\/([^/]+)\/deliveries$/))) return json({ items: [] });
  if ((m = p.match(/^\/api\/webhooks\/([^/]+)$/))) {
    const e = ownedFor(endpoints).find((x) => x.id === m![1]);
    return e ? json(e) : json({ error: { code: "not_found", message: "That endpoint doesn't exist." } }, 404);
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/people$/))) {
    const c = chatsFor().find((x) => x.id === m![1]);
    const ids = c ? [c.ownerId, ...(c.memberIds ?? [])] : [];
    return json({ items: fixtureUsers.filter((u) => ids.includes(u.id)).map((u) => ({ id: u.id, name: u.name })) });
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)$/))) {
    const c = chatsFor().find((x) => x.id === m![1]);
    return c ? json(c) : json({ error: { code: "not_found", message: "That chat doesn't exist." } }, 404);
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/messages$/))) return json({ items: messagesFor(m[1]!), ...(opts.waiting ? { waiting: [waitingFor(m[1]!)] } : {}) });
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/checkpoints$/))) return json({ items: checkpointsFor(m[1]!) });
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/compact$/)))
    return json({ error: { code: "nothing_to_compact", message: "There is nothing to summarise yet." } }, 409);
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/pin$/))) {
    const message = (fixtureMessages[m[1]!] ?? []).find((x) => x.id === m![2]);
    if (!message) return json({ error: { code: "not_found", message: "Message not found." } }, 404);
    message.pinned = (JSON.parse(String(init?.body ?? "{}")) as { pinned?: boolean }).pinned === true;
    return json(isMember() ? forMemberMessage(message) : message);
  }
  if ((m = p.match(/^\/api\/conversations\/([^/]+)\/approvals$/))) return json({ ok: true });
  if ((m = p.match(/^\/api\/bots\/([^/]+)\/capabilities$/))) {
    if (fail("capabilities")) return failError("capabilities");
    return json(
      m[1] === "b_atlas"
        ? {
            skills: [
              { itemId: "web-research", name: "Web research", description: "" },
              { itemId: "pdf-reader", name: "PDF reader", description: "" },
            ],
            mcpServers: [
              { itemId: "github-mcp", name: "GitHub", transport: "http" },
              { itemId: "gmail-mcp", name: "Gmail", transport: "http" },
            ],
          }
        : { skills: [], mcpServers: [] },
    );
  }
  return json({ error: { code: "not_found", message: "Not in the dev fixtures." } }, 404);
}

/** Installs the fixture API when the tab is in fixture mode. */
export function maybeInstallFixtures(): void {
  const params = new URLSearchParams(location.search);
  if (location.pathname.startsWith("/dev/fixtures")) {
    createdBots.length = 0;
    botOverrides.clear();
    computerOverrides.clear();
    routineOverrides.clear();
    createdChats.length = 0;
    readChats.clear();
    fixtureProviders = defaultFixtureProviders();
    fixtureProfiles = defaultFixtureProfiles();
    pendingOpenRouterStates.clear();
    sessionStorage.setItem(FLAG, "1");
    const auth = params.get("auth");
    const compMode = params.get("computer");
    sessionStorage.setItem(
      OPTIONS,
      JSON.stringify({
        as: params.get("as") === "member" ? "member" : "admin",
        auth: auth === "signed-out" || auth === "setup" ? auth : "signed-in",
        sso: params.get("sso") === "1",
        empty: params.get("empty") === "1",
        waiting: params.get("waiting") === "1",
        ...(params.get("archive") !== null ? { archive: params.get("archive")!.split(",").filter(Boolean) } : {}),
        ...(compMode === "booting" || compMode === "stopped" || compMode === "failed" || compMode === "none" ? { computer: compMode } : {}),
        ...(params.get("fail") !== null ? { fail: params.get("fail")!.split(",").filter(Boolean) } : {}),
      } satisfies FixtureOptions),
    );
  }
  if (sessionStorage.getItem(FLAG) !== "1") return;
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light" || theme === "system") setThemePreference(theme);
  setFetch(fixtureFetch);
  console.info("[botyard] Dev fixtures are active for this tab. Close the tab to leave fixture mode.");
}
