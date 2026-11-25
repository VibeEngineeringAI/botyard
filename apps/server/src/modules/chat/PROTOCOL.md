# Chat wire protocol (server `chat` module ⇄ web client)

Server: `ai@7.0.181` (AI SDK v7). Client: `@ai-sdk/react` `useChat` + `DefaultChatTransport` from `ai`.
All routes are under `/api` and need `Authorization: Bearer <token>` when the server has `BOTYARD_API_TOKEN`.
Types referenced here live in `packages/core/src/domain.ts` and `packages/core/src/api.ts`.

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
    ...m.meta,                                  // provider, model, fellBack, inputTokens, outputTokens, trigger
  },
});
```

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
  provider: string;     // provider id; on "start" it is the primary model's, on "finish" the one that actually answered
  model: string;        // model slug, same rule
  fellBack?: boolean;   // on "finish": true when a fallback model answered
  inputTokens?: number; // on "finish"
  outputTokens?: number;
  incomplete?: boolean; // on "finish": true when the turn was aborted or failed partway
};
type BotyardUIMessage = UIMessage<BotyardMessageMetadata>;
```

The assistant message `id` in the stream is the id it is stored under, so after a refetch the same message
replaces the streamed one rather than duplicating it.

### Errors inside the stream

If the model fails **before** producing anything, the server silently tries the bot's fallback models first.
If every model fails, or a model fails **after** text was streamed, the stream carries an
`{"type":"error","errorText":"..."}` chunk (a plain sentence, e.g. `No model could answer. The model provider "prv_x" does not exist. Pick another model in the bot's routing.`),
then a `message-metadata` chunk `{ incomplete: true }`, then `finish`. The stored message keeps what was produced and
ends with a `data-botyard-status` part (see §3). `useChat` exposes the error as `error`.

### Stop button

`useChat().stop()` aborts the fetch. The server notices the disconnect, aborts the model call, releases the
computer, and stores whatever was produced, with a status part `{ type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } }`
appended. Refetch the messages after stopping to get the stored version.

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

- `data-botyard-status`: `{ incomplete: true, reason: "aborted" | "error", error?: string }` — appended to a stored message
  that did not finish. Show a small "stopped" / "failed" marker.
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
5. When done it publishes `message.created` with the **same `messageId`** (the existing message was extended),
   `conversation.changed`, and `bot.working {active:false}`. Refetch the messages and replace by id.

Unattended runs (routines, webhooks, bot-to-bot) deny approval-gated tools automatically: the part goes straight to
`output-denied` with `approval.isAutomatic: true` and reason "No one was present to approve this tool call.".

If the user sends a new message instead of answering, pending approvals in the latest messages are closed as
`output-denied` with reason "The user sent a new message instead of answering." (a `message.created` is published
for that message), and answering them afterwards returns `409 already_answered`.
If continuing after an approval fails outright, the message gets a `data-botyard-status` part with `reason: "error"`.
`requireApprovalFor` matches exact tool names, including namespaced MCP names (`mcp_github__create_issue`).

## 5. Group chats (`kind: "group"`)

- Who answers a user message: the bots in `mentions` (in that order), else bots @Named in the text
  (`@Atlas`, case-insensitive, by bot name), else one bot picked by the conversation's first bot's cheap model
  (demo model: keyword match on bot name/role/instructions), else the first bot.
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
| `message.created {conversationId, messageId}` | any message stored or extended (user, assistant, system; follow-ups; approval continuations; runs; bot-dm) | refetch that conversation's messages (upsert by id) |
| `conversation.changed {conversationId}` | created, renamed/titled, `lastMessageAt`/preview changed, deleted | refetch the conversation list / header; a 404 on refetch means it was deleted |
| `bot.working {conversationId, botId, active}` | a bot starts/stops answering **outside** the request stream (group follow-ups, approval continuations, routine/webhook runs, bot-to-bot) | typing indicator |

The streamed first answer in `/api/chat` does not emit `bot.working` (the stream itself shows progress), but it
does emit `message.created` for the user message and for the assistant message once stored.

## 7. Conversations

- `GET /api/conversations` → `{ items }`, newest activity first (`lastMessageAt ?? createdAt`). Default: `direct` and `group`
  only. `?kind=run` / `?kind=bot-dm` / `?kind=direct` / `?kind=group` returns only that kind.
- `POST /api/conversations` `{ kind: "direct" | "group", botIds, title?, maxBotTurns? }` → `Conversation`.
  `direct` needs exactly one bot and **returns the existing direct conversation with that bot** if there is one
  (`200` when reused, `201` when created). `group` answers `201`.
  `group` needs ≥ 2 distinct bots. Unknown bot ids → 400.
- `PATCH /api/conversations/:id` `{ title?, botIds?, maxBotTurns? }` (botIds only for groups, ≥ 2).
- `DELETE /api/conversations/:id` → `{ ok: true }` (deletes its messages too). 409 while a bot is answering in it.
- New conversations have `title: ""` until the first exchange, after which the server titles them (cheap model; demo: first words of the message) and publishes `conversation.changed`.

## 8. Demo model cues (provider kind `mock`, model `demo`)

Key-less and deterministic, so the product works out of the box. It answers in the bot's voice and says it is the
demo model. In the latest message it reacts to: a `` `backticked command` `` or a line starting with `run ...`
(calls `computer_exec`, then summarises the output), `ask <BotName> ...` (calls `message_bot`), `use the <name> skill`
(calls `load_skill`), and `hand off to @Name` / `pass it to Name` (ends its answer with `@Name, over to you.`, which
triggers that bot in a group chat). Streaming speed: `BOTYARD_DEMO_DELAY_MS` (default 25 ms between chunks).

## 9. How history reaches the model

The server loads the newest 200 messages, shows each bot its own answers as assistant turns (with tool calls and
results) and everyone else's as user turns (`Name: text`), shortens tool outputs older than the last 6 messages to
2,000 characters, and then drops whole messages from the oldest end until about 96,000 characters (~24k tokens)
remain, telling the model how many were left out. Data parts (`data-botyard-*`) are never sent to the model.

## Requested core contract additions

In `domain.ts`, add this field to the object inside `Message.meta`.

```ts
incomplete: z.boolean().optional(),
```

Add this member to the `WorkspaceEvent` union.

```ts
| { type: "message.updated"; conversationId: string; messageId: string }
```

In `api.ts`, add this field to `ApprovalInput` so typed clients can bind a decision to the approval shown on screen.

```ts
approvalId: z.string().optional(),
```

In `keys.ts`, add these members to `keys`. Direct chat indexes, bot DM indexes and spend records live in `keys.workspace`. The turn lock and its expiring holder record live in `keys.messages(conversationId)`. The last two helpers address immutable message parts in the object store.

```ts
directIndex: (botId: string) => `chatidx#direct#${botId}`,
botDmIndex: (a: string, b: string) => `chatidx#botdm#${[a, b].sort().join("#")}`,
spendKey: (botId: string, day: string) => `spend#${botId}#${day}`,
turnLock: "lock#turn",
turnHolder: (id: string) => `holder#${id}`,
messagePartsPrefix: (conversationId: string) => `chat/${conversationId}/parts/`,
messageParts: (conversationId: string, id: string) => `chat/${conversationId}/parts/${id}`,
```

After the schema change, set `meta.incomplete` when an answer stops early. Subscribe clients to `message.updated` before switching edit notifications from `message.created`. Old clients and stored messages use the status part documented above.
