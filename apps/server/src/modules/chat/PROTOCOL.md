# Chat wire protocol (server `chat` module ⇄ web client)

Server: `ai@7.0.181` (AI SDK v7). Client: `@ai-sdk/react` `useChat` + `DefaultChatTransport` from `ai`.
All routes are under `/api` and need a signed-in user: the session cookie (browsers) or `Authorization: Bearer <token>`
(a session token, or the server's `BOTYARD_API_TOKEN`, which acts as the built-in service admin).
Types referenced here live in `packages/core/src/domain.ts`, `packages/core/src/api.ts` and `packages/core/src/management.ts`.

Two roles: **admins** receive the full shapes below; **members** receive reduced shapes with no model, provider,
token or routing details (exact list in §10). Every conversation route answers `404 not_found` to anyone who is
not a participant — being an admin grants no access to someone else's conversation.

## 1. Loading a conversation

1. `GET /api/conversations/:id` → `Conversation`.
2. `GET /api/conversations/:id/messages?limit=100` → `{ items: Message[], cursor? }`, **oldest first**.
   `limit` 1..200 (default 100). Pass `?cursor=` to get the **next newer page**. To show only the
   newest page first, use `?latest=1&limit=50`: it returns the newest 50 (still oldest-first in
   `items`) and `cursor` then pages **older** messages (pass `?latest=1&cursor=...`).
3. Turn each stored `Message` into a `UIMessage` for `useChat({ messages })`:

```ts
const toUI = (m: Message): BotyardUIMessage => ({
  id: m.id,
  role: m.role,                                 // "user" | "assistant" | "system"
  parts: m.parts as BotyardUIMessage["parts"],  // stored exactly as the AI SDK produced them
  metadata: {
    botId: m.author.type === "bot" ? m.author.botId : undefined,
    author: m.author,                           // { type: "user" } | { type: "bot", botId } | { type: "system" }
    createdAt: m.createdAt,
    ...m.meta,                                  // admins: provider, model, fellBack, inputTokens, outputTokens, routingId; everyone: trigger, incomplete
  },
});
```

User messages also carry `userId`: the person who wrote it (show their name in group chats with several people).

`role` vs `author`: in direct and group chats, the user's messages are `role: "user"` / `author.type: "user"`,
every bot answer is `role: "assistant"` with `author: { type: "bot", botId }`. In `bot-dm` conversations the
asking bot's message is `role: "user"` but `author: { type: "bot", botId }` — always render the sender from
`author`, never from `role`. `role: "system"` messages (`author.type: "system"`) are notices from Botyard,
e.g. "The bots are waiting for you before they continue." — render them as a centred note, not as a chat bubble.
In `run` conversations the routine/webhook prompt is `role: "user"` with `author: { type: "system" }` and
`meta.trigger` like `"routine:<routineId>"` or `"webhook:<ref>"`; show it as "Routine prompt" rather than as the user.

## 2. Sending a message — `POST /api/chat`

Configure the transport so it sends **only the newest message** (the server loads history itself):

```ts
import { DefaultChatTransport } from "ai";
const transport = new DefaultChatTransport<BotyardUIMessage>({
  api: `${baseUrl}/api/chat`,
  headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  prepareSendMessagesRequest: ({ id, messages, body }) => ({
    body: {
      id,                                    // the conversation id (pass it as useChat({ id: conversationId }))
      message: messages[messages.length - 1], // { id, role: "user", parts }
      mentions: body?.mentions,               // optional: bot ids, group chats only
      useComputer: body?.useComputer,         // optional: false = no computer tools this turn
    },
  }),
});
// send: sendMessage({ text }, { body: { mentions: ["bot_..."], useComputer: true } })
```

Body (`ChatRequest`): `{ id: string, message: { id, role: "user", parts }, mentions?: string[], useComputer?: boolean }`.
User message `parts` may contain `{ type: "text", text }` (required: at least one non-empty text part)
and `{ type: "file", mediaType, url, filename? }` parts (whole message ≤ ~150 KB for now, else `413 too_large`;
other part types are dropped). **The server stores the user message under its own time-ordered id**. Each stored user message includes a server-generated
`{ type: "data-botyard-client-id", data: <submitted id> }` part for matching the optimistic message. After the stream ends, refetch the messages and replace your
local list (`setMessages(items.map(toUI))`); the assistant message keeps the id it had in the stream.

### Responses

- `200` — an AI SDK **UI message stream** (`content-type: text/event-stream`, header `x-vercel-ai-ui-message-stream: v1`),
  exactly what `DefaultChatTransport` consumes. One assistant message per response.
- `400 invalid_request` (bad body / empty text), `400 read_only` (a `bot-dm` or `run` conversation: watch only),
  `404 not_found` (conversation, or every bot in it, is gone), `429 budget_exceeded` (the bot hit `maxDailyUsd` today),
  `409 turn_in_progress` — a bot is already answering in this conversation (another tab, a group follow-up,
  an approval continuation). Show "A bot is still answering" and let the user retry; listen for `bot.working`
  `active:false` / `conversation.changed` to know when it is free.
  Errors use the standard body `{ error: { code, message } }`; `useChat` surfaces them through `error`.

### Message metadata (who is answering)

The assistant message carries metadata. It arrives in the stream's `start` chunk and is merged again on `finish`:

```ts
type BotyardMessageMetadata = {
  botId: string;        // which bot is answering — use it for name, colour, glyph
  createdAt: number;    // epoch ms
  incomplete?: boolean; // on "finish": true when the turn was aborted or failed partway
  // Admins only (absent for members):
  provider?: string;    // provider id; on "start" it is the first candidate's, on "finish" the one that actually answered
  model?: string;       // model slug, same rule
  fellBack?: boolean;   // on "finish": true when a model other than the first candidate answered
  inputTokens?: number; // on "finish"
  outputTokens?: number;
  routingId?: string;   // on "finish": id of the RoutingDecision of the last model call (GET /api/routing/decisions/:id)
  routing?: { task: "chat" | "tool-use" | "unattended"; tier: "simple" | "standard" | "complex"; decisionId?: string };
};
type BotyardUIMessage = UIMessage<BotyardMessageMetadata>;
```

The assistant message `id` in the stream is the id it is stored under, so after a refetch the same message
replaces the streamed one rather than duplicating it.

### Errors inside the stream

If the model fails **before** producing anything, the server silently tries the next candidate model (see §11).
If every model fails, or a model fails **after** text was streamed, the stream carries an
`{"type":"error","errorText":"..."}` chunk, then a `message-metadata` chunk `{ incomplete: true }`, then `finish`.
- Admins get the detailed sentence, e.g. `No model could answer. The model provider "prv_x" does not exist. Pick another model in the bot's routing.`
- Members get one of these fixed sentences, by category:
  `rate_limited` "The bot is busy right now. Try again in a moment." · `auth`/`not_configured` "The bot's model is not set up correctly. Ask an admin to check it." ·
  `timeout` "The bot took too long to answer. Try again." · `unavailable`/`empty` "The bot could not answer right now. Try again in a moment." ·
  `bad_request` "The bot could not process this request." · anything else "Something went wrong while the bot was answering."

The stored message keeps what was produced, has `meta.incomplete: true`, and ends with a `data-botyard-status` part (see §3).
`useChat` exposes the error as `error`.

### Stop button

`useChat().stop()` aborts the fetch. The server notices the disconnect, aborts the model call, releases the
computer, and stores whatever was produced with `meta.incomplete: true` and a status part
`{ type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } }` appended. Refetch the messages after stopping to get the stored version.

## 3. Parts you will see in assistant messages

Standard AI SDK v7 UI parts: `step-start`, `text`, `reasoning`, `file`, `source-url`, and tool parts.
Tool parts are typed **static** tools: `type: "tool-<toolName>"`, with `toolCallId`, `state`, `input`, `output`, `errorText`, `approval`.
States: `input-streaming` → `input-available` → `output-available` | `output-error` | (approval states below).

Tools a bot may have (only those that apply to it):

| tool name | input | output |
|---|---|---|
| `computer_exec` | `{ command, cwd?, timeoutMs? }` | `{ exitCode: number \| null, stdout, stderr, timedOut, truncated: boolean }` |
| `computer_write_file` | `{ path, content }` | `{ ok: true, path, bytes }` |
| `computer_read_file` | `{ path }` | `{ path, content, bytes, truncated }` |
| `message_bot` | `{ bot, message }` (bot name or id) | `{ botId, botName, conversationId, reply }` |
| `load_skill` | `{ name }` | `{ name, instructions, files: string[] }` |
| `read_skill_file` | `{ skill, path }` | `{ path, content }` |

MCP tools are **dynamic** tools: `type: "dynamic-tool"`, with `toolName: "mcp_<server>__<tool>"` (server name
lowercased, non-alphanumerics → `_`), same states and fields. Their `output` is the MCP result
(`{ content: [{ type: "text", text }], isError }`).

Tool failures appear as `state: "output-error"` with a plain-sentence `errorText` (e.g. "Atlas is not allowed to message Juno.").
`message_bot` runs the other bot in a `bot-dm` conversation (listed with `?kind=bot-dm`); its `output.conversationId` links to it.

Data parts the server adds (render or ignore; they are never sent to the model):

- `data-botyard-status`: `{ incomplete: true, reason: "aborted" | "error", error?: string, category?: string }` — appended to a stored message
  that did not finish (`category` is the error category above; members get `error` as the category's plain sentence and no `category`). Show a small "stopped" / "failed" marker. New messages also carry `meta.incomplete: true`; the
  status part is still written for older clients and is the only marker on messages stored before `meta.incomplete` existed.
- `data-botyard-note`: `{ text: string }` — e.g. "The GitHub MCP server could not be reached; its tools were unavailable for this answer."

## 4. Tool approvals

A tool listed in the bot's `requireApprovalFor` does not run until the user approves it. This uses the AI SDK's
native approval states, but the **answer goes to a Botyard route**, not back through `useChat`:

1. The model calls the tool. The stream (and the stored message) contains the tool part with
   `state: "approval-requested"`, `approval: { id, requestReason? }`, and the full `input`. The turn then ends
   (the stream finishes normally). The pending approval is stored, so it is still there after a reload.
2. Render "Atlas wants to run `computer_exec` with { command: "rm -rf build" } — Approve / Deny".
3. On click: `POST /api/conversations/:conversationId/approvals` with `ApprovalInput`
   `{ toolCallId: part.toolCallId, approvalId: part.approval.id, approved: boolean, reason?: string }` → `{ ok: true }`.
   - For an MCP call, the stored decision is bound to the installed server, transport configuration and remote tool name. A changed binding, including a pending call from before binding was recorded, becomes a denial.
   - Older clients may omit `approvalId`. A reused provider call id then returns `409 ambiguous_approval`.
   - `404` no such pending approval, `409 already_answered` if it was already answered, `409 turn_in_progress` if a bot is busy.
   - Do **not** call `addToolApprovalResponse` + `sendAutomaticallyWhen`: `/api/chat` only accepts user messages.
     (Calling `addToolApprovalResponse` alone for an optimistic local state change is fine.)
4. The server stores the decision on the part (`state: "approval-responded"`, `approval.approved`), then continues
   the same assistant message **on the server**: it publishes `bot.working {active:true}`; when there are several
   pending approvals in one message it waits until all are answered. Approved tools run; a denial becomes an
   `output-denied` tool part (the model is told "The user denied this tool call: <reason>") and the model reacts.
   Recording the decision publishes `message.updated` for that message.
5. When done it publishes `message.updated` with the **same `messageId`** (the existing message was extended),
   `conversation.changed`, and `bot.working {active:false}`. Refetch the messages and replace by id.

Unattended runs (routines, webhooks, bot-to-bot) deny approval-gated tools automatically: the part goes straight to
`output-denied` with `approval.isAutomatic: true` and reason "No one was present to approve this tool call.".

If the user sends a new message instead of answering, pending approvals in the latest messages are closed as
`output-denied` with reason "The user sent a new message instead of answering." (a `message.updated` is published
for that message), and answering them afterwards returns `409 already_answered`.
If continuing after an approval fails outright, the message gets `meta.incomplete: true` and a `data-botyard-status` part with
`reason: "error"` (published as `message.updated`).
`requireApprovalFor` matches exact tool names, including namespaced MCP names (`mcp_github__create_issue`).

## 5. Group chats (`kind: "group"`)

- Who answers a user message: the bots in `mentions` (in that order), else bots @Named in the text
  (`@Atlas`, case-insensitive, by bot name), else one bot picked by the conversation's first bot's `route` model
  (its policy's `route` task; without a policy its `routing.cheap`; demo model: keyword match on bot name/role/instructions), else the first bot.
- People: the person who created the group (`ownerId`) and the people in `memberIds` can all read and send. Only the owner
  changes `memberIds` or deletes the group (`403 forbidden` for other members).
- The **first** responder streams in the `/api/chat` response (its `metadata.botId` tells you who it is).
- After that stream ends, further turns run **on the server**:
  - other bots named in `mentions`/@Names of the user message, in order;
  - any bot @mentioned in a bot's answer (if it is in the conversation and is not the bot that wrote it).
  A pending approval pauses this queue. Answering the final pending call resumes it with the original turn count and computer preference.
  Approvals stored before queue persistence can resume new handoffs within the original cap. The old records lack the explicit mention list.
  Up to `conversation.maxBotTurns` bot answers per user message, counting the first. If more were due when the
  limit is hit, the server stores a `role: "system"` message: "The bots are waiting for you before they continue."
- For each follow-up turn the server publishes, in order: `bot.working {conversationId, botId, active:true}`,
  `message.created {conversationId, messageId}`, `conversation.changed {conversationId}`,
  `bot.working {..., active:false}`. Show a typing indicator for the bot while `active` and refetch on `message.created`.
- While follow-ups are running, `POST /api/chat` on that conversation returns `409 turn_in_progress`.
- Each bot sees the transcript with other bots' messages attributed by name ("Nova: ...").

## 6. Live events (`GET /api/events`, SSE, `data: <WorkspaceEvent json>`)

Emitted by the chat module:

| event | when | client action |
|---|---|---|
| `message.created {conversationId, messageId}` | a new message stored (user, assistant, system; follow-ups; runs; bot-dm) | refetch that conversation's messages (upsert by id) |
| `message.updated {conversationId, messageId}` | a stored message changed: an approval decision, an approval continuation, a pending approval closed by a new message | refetch and replace that message by id |
| `conversation.changed {conversationId}` | created, renamed/titled, `lastMessageAt`/preview changed, deleted | refetch the conversation list / header; a 404 on refetch means it was deleted |
| `bot.working {conversationId, botId, active}` | a bot starts/stops answering **outside** the request stream (group follow-ups, approval continuations, routine/webhook runs, bot-to-bot) | typing indicator |
| `routing.decision {decisionId}` | **admins only**: a model call's routing decision was stored (one per model call: each step of a turn, titles, group routing, the complexity judge) | refresh routing views |

The streamed first answer in `/api/chat` does not emit `bot.working` (the stream itself shows progress), but it
does emit `message.created` for the user message and for the assistant message once stored.

Events reach clients connected to any server process that shares the stores: each process also writes its events
to the `workspace-events` partition and tails the others' (typically within 0.1–1 s).

## 7. Conversations

- `GET /api/conversations` → `{ items }`, newest activity first (`lastMessageAt ?? createdAt`): the caller's own
  conversations, group chats they are a member of, and conversations with no owner (bot-to-bot, runs, data from before
  accounts). Default: `direct` and `group` only. `?kind=run` / `?kind=bot-dm` / `?kind=direct` / `?kind=group` returns only that kind.
- `POST /api/conversations` `{ kind: "direct" | "group", botIds, title?, maxBotTurns?, memberIds? }` → `Conversation`
  with `ownerId` = the caller. `direct` needs exactly one bot and **returns the caller's existing direct conversation
  with that bot** if there is one (`200` when reused, `201` when created); each person has their own. `group` answers
  `201`, needs ≥ 2 distinct bots, and may list other people in `memberIds` (user ids; unknown ids → 400; the owner is
  dropped from the list). Unknown bot ids → 400. `memberIds` on a direct conversation → 400.
- `PATCH /api/conversations/:id` `{ title?, botIds?, maxBotTurns?, memberIds? }` (botIds only for groups, ≥ 2;
  memberIds only for groups, only by the owner, replaces the list).
- `DELETE /api/conversations/:id` → `{ ok: true }` (deletes its messages too). 409 while a bot is answering in it;
  403 for a group member who is not the owner.
- Every route with a conversation id (get, patch, delete, messages, chat, approvals) answers 404 to non-participants.
- New conversations have `title: ""` until the first exchange, after which the server titles them (the bot's `title` model; demo: first words of the message) and publishes `conversation.changed`.
- `PUT /api/conversations/:id/tier` `{ tier: "simple" | "standard" | "complex" | null }` → `{ ok: true }` — **admins only**
  (403 for members), works on any conversation and returns no content. Pins (or with `null` unpins) the complexity tier.

## 8. Demo model cues (provider kind `mock`, model `demo`)

Key-less and deterministic, so the product works out of the box. It answers in the bot's voice and says it is the
demo model. In the latest message it reacts to: a `` `backticked command` `` or a line starting with `run ...`
(calls `computer_exec`, then summarises the output), `ask <BotName> ...` (calls `message_bot`), `use the <name> skill`
(calls `load_skill`), and `hand off to @Name` / `pass it to Name` (ends its answer with `@Name, over to you.`, which
triggers that bot in a group chat). Streaming speed: `BOTYARD_DEMO_DELAY_MS` (default 25 ms between chunks).

## 9. How history reaches the model

- With the compaction service running and the bot's policy allowing compaction (`compaction.enabled`, default on):
  the system prompt ends with a section **"Earlier in this conversation (summary written by Botyard)"** holding the
  newest checkpoint's summary; then the pinned messages the checkpoint covers; then every message after the checkpoint.
  Tool outputs in all but the newest `compaction.keepRecentMessages` messages are shortened to `compaction.toolOutputChars`
  characters in what the model sees (stored messages keep them whole). If the result is larger than the smallest
  context window among the models the turn may use, the server compacts first (`reason: "overflow"`) and rebuilds;
  if it is still too large, the oldest turns are dropped as below. After every turn a background compaction check is queued.
- Otherwise: the newest 200 messages; tool outputs older than the last 6 messages are shortened to 2,000 characters, and
  whole messages are dropped from the oldest end until about 96,000 characters (~24k tokens) remain, with a note telling
  the model how many were left out.
- Either way each bot sees its own answers as assistant turns (with tool calls and results) and everyone else's as user
  turns (`Name: text`). Data parts (`data-botyard-*`) are never sent to the model.

## 10. What a member's client receives

Members (`role: "member"`) get the same routes and stream with these fields **absent**:

| where | absent fields |
|---|---|
| stream `start` / `finish` / `message-metadata` chunks (`messageMetadata`) | `provider`, `model`, `fellBack`, `inputTokens`, `outputTokens`, `routingId`, `routing`, `usage` |
| every stream chunk | `providerMetadata` (any key ending in `ProviderMetadata`); `custom` chunks are dropped entirely |
| stream `error` chunk | the detailed text: `errorText` is the category sentence from §2 |
| `tool-output-error` / `tool-input-error` `errorText` | replaced by "Something went wrong while the bot was answering." when it could name a provider or model |
| `Message.meta` (messages route) | `provider`, `model`, `fellBack`, `inputTokens`, `outputTokens`, `routingId` |
| `Message.parts[*]` | `providerMetadata`, `callProviderMetadata` and any other `*ProviderMetadata` key |
| `data-botyard-status` part | `category`; `error` is the category sentence |
| `Conversation` (list, get, create, patch) | `pinnedTier`, `complexity` |
| live events | `routing.decision`, `models.changed` |
| routes | `PUT /api/conversations/:id/tier` and `POST /api/models/policies/:id/preview` answer 403 |

Errors that reach other bots (`message_bot` tool errors) and routine/webhook runs use the plain category sentence for everyone.
The model's own text is not filtered: a model may still describe itself in its answer.

## 11. Model choice (admins: how a turn is routed)

- Each model call has a task: `chat` (a person's turn), `tool-use` (a call after the turn used a tool, or a turn that
  plainly asks for the computer, a skill or an MCP tool, or an approval continuation), `unattended` (routines, webhooks,
  bot-to-bot), `title`, `route` (picking the group responder), `classify` (the complexity judge).
- For `chat`, `tool-use` and `unattended` the turn's complexity tier is assessed first (signals from the conversation's
  recent messages and the person's recent conversations with the bot; optionally the `classify` model). Stepping up a
  tier is immediate; stepping down needs `stepDownAfter` lower assessments in a row. `PUT .../tier` and the bot's
  `pinnedTier` override it.
- Candidates come from the bot's policy (`ModelDirectory.resolve`) for that tier, then the next tiers' models, then the
  bot's pinned routing or the demo model. Without the models service: the bot's pinned `primary` + `fallbacks`
  (`cheap`, else primary, for titles and routing). A candidate that fails before any content is skipped; once content
  has streamed the model is never switched. A chat turn that starts using tools moves to the `tool-use` list at the step
  boundary only if that list does not include the current model.
- One `RoutingDecision` per model call (`GET /api/routing/decisions`), with error categories only; the assistant
  message's `meta.routingId` is the decision of its last call.
- `POST /api/models/policies/:id/preview` `{ task?, text, botId?, conversationId? }` → `{ assessment, candidates }` —
  admins only; stores nothing (the judge, when the policy asks for it and a `botId` is given, is called without recording a decision).
