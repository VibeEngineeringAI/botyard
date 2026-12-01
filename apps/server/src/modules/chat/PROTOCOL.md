# Chat wire protocol (server `chat` module ⇄ web client)

Server: `ai@7.0.181` (AI SDK v7). Client: `@ai-sdk/react` `useChat` + `DefaultChatTransport` from `ai`.
All routes are under `/api` and need a signed-in user: the session cookie (browsers) or `Authorization: Bearer <token>`
(a session token, or the server's `BOTYARD_API_TOKEN`, which acts as the built-in service admin).
Types referenced here live in `packages/core/src/domain.ts`, `packages/core/src/api.ts` and `packages/core/src/management.ts`.

Two roles: **admins** receive the full shapes below; **members** receive reduced shapes with no model, provider,
token or routing details (exact list in §10). Every conversation route answers `404 not_found` to anyone who may
not read the conversation (§7) — being an admin grants no access to someone else's conversation.

## 1. Loading a conversation

1. `GET /api/conversations/:id` → `Conversation`.
2. `GET /api/conversations/:id/messages?limit=100` → `{ items: Message[], cursor? }`, **oldest first**.
   `limit` 1..200 (default 100). Pass `?cursor=` to get the **next newer page**. To show only the
   newest page first, use `?latest=1&limit=50`: it returns the newest 50 (still oldest-first in
   `items`) and `cursor` then pages **older** messages (pass `?latest=1&cursor=...`).
   A request without `cursor` may also carry `waiting: Message[]`: messages sent while a bot was answering that no
   turn has taken yet (§15). They are not part of the conversation yet; show them after the newest message.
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

Body (`ChatRequest`): `{ id: string, message: { id, role: "user", parts }, mentions?: string[], useComputer?: boolean, whenBusy?: "steer" | "queue" | "refuse", detached?: boolean }`.
`whenBusy` says what happens when a bot is already answering (default `steer`; §15).
`useComputer: false` covers everything done for that message: the chat's bot answers without computer tools, and so
does every bot that works on the message for it — a bot picked with @ in a direct chat (the pick stores the choice in
`data-botyard-handoff`, so it holds whichever turn passes the message on; picks stored before have none and follow
that turn), a bot the chat's bot asks with `message_bot`, and bots those ask in turn. Routines and webhooks are not
affected: they run with the bot's computer as before.
User message `parts` may contain `{ type: "text", text }` and `{ type: "file", mediaType, url, filename? }` parts
(required: at least one non-empty text part or attachment; whole message ≤ ~150 KB for now, else `413 too_large`;
other part types and blank text parts are dropped). A file part's `url` must be a `data:` URL (the file itself, inside the message); any
link (`https:` too) answers `400 invalid_attachment`, and so do more than 10 files in one message. The server never
fetches a link for a model: a link stored by an earlier version reaches the model as a note naming it. Clients should
still not load remote attachments automatically: show a link or ask first. **The server stores the user message under its own time-ordered id**. Each stored user message includes a server-generated
`{ type: "data-botyard-client-id", data: <submitted id> }` part for matching the optimistic message. After the stream ends, refetch the messages and replace your
local list (`setMessages(items.map(toUI))`); the assistant message keeps the id it had in the stream.

### Responses

- `200` — an AI SDK **UI message stream** (`content-type: text/event-stream`, header `x-vercel-ai-ui-message-stream: v1`),
  exactly what `DefaultChatTransport` consumes. One assistant message per response.
  **Keep-alive:** the stream opens with the SSE comment `: stream-open` and, whenever it has had nothing to send for
  15 seconds (a tool is running), sends `: keep-alive`. Comment lines carry nothing about the turn; the AI SDK's stream
  parser (`eventsource-parser`) skips them, and a hand-written reader must skip lines that start with `:` too. A client
  may treat a stream that stays silent for 45 seconds as dead.
- `202` — a bot was already answering, and the message was accepted for it: JSON `{ waiting: Message }`, no stream (§15).
  Also the answer to a **resend**: the same `message.id` from the same person again (a response that was lost). The
  message is not stored or answered a second time; the response carries the header `Idempotent-Replayed: true` and the
  message as it was accepted. The one exception is the Retry of a message whose answer failed with an error (nothing
  but failed answers after it, and the notes of bots picked with @ that were asked for it): that is answered again,
  under the resent `useComputer` and `mentions`, without a second copy. A client id is remembered for 7 days, per person
  and conversation. A resend is not a new message: it never denies a tool call waiting for approval, and messages
  waiting with that approval keep waiting.
  Also the answer when the chat is idle but messages left waiting (with an approval this message walks past, or by a
  server that went away) include one that chose differently about the computer: this message waits behind them, and
  they are answered in the order sent (§15).
- `409 client_id_reused` — that `message.id` was already sent by this person with different parts, `mentions`,
  `useComputer` or `whenBusy`. Nothing is stored, nothing is confirmed, and a pending approval is left as it was; send
  the edited message under a new id.
- `400 invalid_request` (bad body / empty text), `400 read_only` (a `bot-dm` or `run` conversation: watch only),
  `404 not_found` (conversation, or every bot in it, is gone), `429 budget_exceeded` (the bot hit `maxDailyUsd` today;
  members read "<Bot> cannot answer more today.", admins the amount and where to change it), `400 invalid_attachment` (above),
  `409 turn_in_progress` — only with `whenBusy: "refuse"`: a bot is already answering in this conversation and the
  message was not taken. Retry when `bot.working` `active:false` / `conversation.changed` says it is free.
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

### The stream is a view of the turn, not the turn

A turn belongs to its conversation and runs on the server until it finishes or someone stops it. **Closing the
connection stops nothing**: when the reader of `/api/chat` goes away (a phone locks, a tab is put in the background, a
network drops, `useChat().stop()` aborts the fetch), the turn runs on with no reader, exactly like a group follow-up,
and its answer is stored complete. Approval requests and offered choices wait in the stored message as usual.

A client that loses its stream must not show an error. It should:

1. show the bot as working from `bot.working` events, and after any gap (the stream broke, the events reconnected, the
   app came back to the foreground) ask `GET /api/conversations/:id/turn` → `{ active: boolean, botId?: string }`:
   `active` says a turn holds the conversation, `botId` which bot is answering right now (absent while the responder
   is being chosen or between two bots of a group chat). The server records this before it publishes the matching
   `bot.working` event, so an answer asked for after an event is never older than the event;
2. refetch the messages on `message.created` and when it comes back: the stored assistant message has the id the
   stream gave it, so it replaces the partial copy;
3. drop a stream that stays silent for 45 seconds, or that still looks open while `turn.active` is false.

What still ends a turn nobody is watching: the step limit (10 model calls, counted from the person's last message
when they steer the turn, §15), each command's own timeout
(`computer_exec` `timeoutMs`, at most 10 minutes), the wait for a model to start answering (45 seconds per call), the
group's `maxBotTurns`, the bot-to-bot chain depth (3), and a ceiling of 2 hours per turn (stored like a stop). The
bot's daily budget (`maxDailyUsd`) is checked when a turn starts, so it refuses the next turn rather than cutting a
running one. A server shutdown stops running turns (stored as stopped).

### Stop button — `POST /api/conversations/:id/stop`

→ `{ stopped: boolean }`: `true` when a turn was running and has been asked to stop, `false` when none was. No body.

- **Who may stop:** anyone who may read the conversation (§7): the owner of a direct chat; in a group chat the owner
  and every person in `memberIds`, whoever sent the message being answered; for a `run` its owner; for a `bot-dm`
  whoever may read its source. Everyone else gets `404`, admins included.
- It works from any device and whether or not any stream is attached. The request is written to the conversation's
  partition (it names the turn it stops, so a late one cannot stop the next turn) and announced on the shared event
  bus, so it reaches the turn on whichever server process runs it, usually within a second; the process also looks
  for it each time it renews the conversation lock (every 30 seconds), in case the announcement is lost.
- The server aborts the model call and any running command, releases the computer, and stores whatever was produced
  with `meta.incomplete: true` and a status part `{ type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } }`
  appended. An attached stream ends by itself with an `abort` chunk; everyone else hears `message.created` and
  `bot.working {active:false}`. In a group chat the bots that were due next do not answer.
- The web client's Stop button calls this route and never relies on closing the connection.
- Messages that were waiting for the stopped turn (§15) are stored after it and not answered. A stop that arrives
  while the server answers waiting messages by itself does the same for what waits at that moment; whatever is sent
  afterwards is answered normally.

## 3. Parts you will see in assistant messages

Standard AI SDK v7 UI parts: `step-start`, `text`, `reasoning`, `file`, `source-url`, and tool parts.

**A `reasoning` part may have no text.** OpenAI's and Anthropic's current models reason before they answer and
return that reasoning sealed unless asked for a summary: the part is there (its `providerMetadata` is what lets the
server hand the reasoning back on the next call) and `text` is `""`. The server asks for summaries on calls to a
profile with `supports.reasoning` (§9), and even then a part can come back empty. Show reasoning only when its text
is not blank; while an answer streams and nothing visible has arrived yet, show that the bot is thinking. Stored
parts are never trimmed for this: the empty ones are replayed to the model.
Tool parts are typed **static** tools: `type: "tool-<toolName>"`, with `toolCallId`, `state`, `input`, `output`, `errorText`, `approval`.
States: `input-streaming` → `input-available` → `output-available` | `output-error` | (approval states below).

Tools a bot may have (only those that apply to it):

| tool name | input | output |
|---|---|---|
| `computer_exec` | `{ command, cwd?, timeoutMs? }` | `{ exitCode: number \| null, stdout, stderr, timedOut, truncated: boolean }` |
| `computer_write_file` | `{ path, content }` | `{ ok: true, path, bytes }` |
| `computer_read_file` | `{ path }` | `{ path, content, bytes, truncated }` |
| `computer_show_image` | `{ path, alt }` | `{ imageId, alt, width, height, bytes }` |
| `message_bot` | `{ bot, message }` (bot name or id) | `{ botId, botName, conversationId, reply }` |
| `load_skill` | `{ name }` | `{ name, instructions, files: string[] }` |
| `create_skill` | `{ name, description, instructions }` | `{ id, name, created }` |
| `create_routine` | `{ name, prompt, cron?, timezone? }` | `{ id, name, created }` |
| `create_webhook` | `{ name, prompt }` | `{ id, name, created, url, page }` |
| `register_mcp_server` | `{ name, description, url, auth?: { header?, scheme: "bearer" \| "plain", label } }` | `{ id, name, created, outcome, page, message, secrets? }` |
| `install_marketplace_item` | `{ item }` (id or exact name) | `{ id, name, type, outcome, page, message, secrets? }` |
| `find_marketplace_items` | `{ query?, type? }` | `{ items: { id, name, type, publisher, description, onThisBot, needsSecrets: string[] }[], more }` |
| `list_integrations` | `{}` | `{ skills, mcpServers: { itemId, name, address? }[], routines: { id, name, enabled, schedule?, page }[], webhooks: { id, name, enabled, url, page }[] }` |
| `read_skill_file` | `{ skill, path }` | `{ path, content }` |
| `library_list` | `{ query? }` | `{ items: { id, name, bytes, contentType, pinned, createdAt }[], destinations: PublicDestination[] }` |
| `library_send` | `{ file, destination, folder?, name? }` (file: id or exact name) | `LibrarySendResult & { message }`: `{ destination, destinationName, path, bytes, next?, message }` |
| `library_save` | `{ path, name? }` | `{ id, name, bytes, contentType, expiresAt? }` |
| `library_load` | `{ file, path }` | `{ path, bytes }` |

`outcome` is `installed`, `already_installed` or `needs_secrets`. With `needs_secrets` nothing was installed: `secrets` lists `{ name, label }` of the keys the item needs, and the user enters them on `page` (`/marketplace/<id>`), never in chat. `register_mcp_server` adds an HTTP tool server to the workspace Marketplace (`source: "workspace:chat"`, id `bot-mcp-…`) and installs it on the bot; its address must pass the registry rule (public https unless `BOTYARD_MCP_ALLOW`), which is checked before the user is asked, and `approval.requestReason` names the host it will talk to. `register_mcp_server` and `install_marketplace_item` always need approval.

Creation tools are available in a direct chat with a bot manager. The result links to the resource. A matching live resource returns `created: false`. Skill publication always needs approval. Display the full instructions, the workspace audience and the bot receiving the install. A routine with a cron schedule always needs approval. Display its prompt, cron, timezone (UTC by default) and the server's first-run estimate in `approval.requestReason`. Approval activates the schedule at the next occurrence after the decision. Manual routines and signed webhooks follow the bot's configured tool approvals.

The `library_*` tools act on the Library of the one person the turn answers: the owner of a direct chat
while they read it, or the owner of a routine or webhook run. A group chat has none of them (its transcript and
the bots' computers are shared with its members), nor does a bot-to-bot turn, and `library_save`/`library_load`
come only with the computer. `library_send` waits for approval when its destination has `requireApproval`
(or the bot's settings list it); `approval.requestReason` names the file, the destination (by name) and the path
it will land at, e.g. `If approved, "Episode 01.mp4" (512.0 MiB) is sent to Ferrofin media as shows/Danny Go!/Episode 01.mp4.`
Such a send is bound to the file it named when it asked (the part keeps `botyardLibraryBinding: { ownerId, fileId,
sha256 }`, never shown to the model): once approved it sends that file by id, or fails when it is gone, and an
approval without a binding for the person's own Library is turned into a denial. A send that needs approval
while its file is not in the Library (a `library_save` in the same step, say) is denied at once with the reason.
In an unattended run such a send is denied. The result carries `destinationName` beside `destination` (the id).
A Library file changing (added, renamed, pinned, deleted) sends `library.changed` to its owner only.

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
- `data-botyard-unavailable`: `{ reason: "missing" | "damaged" | "failed" }` — only in `GET /api/conversations/:id/messages`, and then the message's only part. An oversized message keeps its parts in object storage; when they cannot be read the message is listed with this part instead of failing the page, so the page's cursor and every older page still load. `missing` (the stored content is gone) and `damaged` (it is not a list of parts that each have a `type`) are permanent; `failed` was a read error, so asking for the same page again (same `cursor`) may return the content. Reading never writes it back, and the model, approvals, compaction and pins never see it: those paths still fail on such a message rather than act on content they do not have.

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

A message sent **while the turn that asked was still running** waits with the approval and reaches the bot when the
turn continues (§15). If the user sends a new message afterwards instead of answering, pending approvals in the latest messages are closed as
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
  changes who is in it (`memberIds`, `memberEmails`, `addMemberIds`, `addMemberEmails`) or deletes the group (`403 forbidden` for other members).
  `GET /api/conversations/:id/people` shows who they are (§7).
- The **first** responder streams in the `/api/chat` response (its `metadata.botId` tells you who it is).
- After that stream ends, further turns run **on the server**:
  - other bots named in `mentions`/@Names of the user message, in order;
  - any bot @mentioned in a bot's answer (if it is in the conversation and is not the bot that wrote it).
  A pending approval pauses this queue. Answering the final pending call resumes it with the original turn count and computer preference.
  Approvals stored before queue persistence can resume new handoffs within the original cap. The old records lack the explicit mention list.
  Up to `conversation.maxBotTurns` bot answers per user message, counting the first. If more were due when the
  limit is hit, the server stores a `role: "system"` message: "The bots are waiting for you before they continue."
- For each turn the server publishes, in order: `bot.working {conversationId, botId, active:true}`,
  `message.created {conversationId, messageId}`, `conversation.changed {conversationId}`,
  `bot.working {..., active:false}`. Show a typing indicator for the bot while `active` and refetch on `message.created`.
- While bots are answering, `POST /api/chat` on that conversation answers `202`: the message waits until they have
  finished with the one before, or joins the turn of the bot it names (§15).
- Each bot sees the transcript with other bots' messages attributed by name ("Nova: ...").

## 6. Live events (`GET /api/events`, SSE, `data: <WorkspaceEvent json>`)

Emitted by the chat module:

| event | when | client action |
|---|---|---|
| `message.created {conversationId, messageId}` | a new message stored (user, assistant, system; follow-ups; runs; bot-dm), or accepted to wait for a running turn (§15; `messageId` is then its waiting id) | refetch that conversation's messages (upsert by id; replace `waiting`) |
| `message.updated {conversationId, messageId}` | a stored message changed: an approval decision, an approval continuation, a pending approval closed by a new message | refetch and replace that message by id |
| `conversation.changed {conversationId, messageOnly?}` | created, renamed/titled, people changed, deleted; with `messageOnly: true` only `lastMessageAt`/preview changed (a message was stored) | refetch the conversation list / header; a 404 on refetch means it was deleted |
| `bot.working {conversationId, botId, active}` | a bot starts/stops answering: every turn, including the one streamed in a `/api/chat` response (other devices, and a client whose stream broke, show the bot at work from this) | typing indicator and Stop button; `GET .../turn` gives the same after a gap |
| `routing.decision {decisionId}` | **admins only**: a model call's routing decision was stored (one per model call: each step of a turn, titles, group routing, the complexity judge) | refresh routing views |

Conversation events (`message.*`, `conversation.changed`, `bot.working`, `checkpoint.created`) reach only people who may
read that conversation (§7) at the time of the event; someone removed from a group stops receiving them, and so stops
receiving the events of the group's bot-to-bot chats.

The streamed first answer in `/api/chat` emits `bot.working` like every other turn (`active:false` is published
just before the stream closes; a client reading the stream can ignore both), and `message.created` for the user
message and for the assistant message once stored. A stop request publishes `conversation.changed`.

Events reach clients connected to any server process that shares the stores: each process also writes its events
to the `workspace-events` partition and tails the others' (typically within 0.1–1 s).

A deleted conversation's `conversation.changed` reaches the people who could read it (for a few minutes after the
deletion the server remembers who took part, nothing else). A stream whose reader has fallen about 100 events behind is
closed, and each session keeps at most 8 streams open in one server process (opening another closes the oldest);
reconnect and refetch as after any gap.

## 7. Conversations

- Who may read a conversation (every route with a conversation id, the list, and live events use this one rule; admins get nothing extra):

  | kind | readable by |
  |---|---|
  | `direct`, `group` | its owner and `memberIds`; with no owner (data from before accounts, the seeded chats): everyone |
  | `run` | its `ownerId`: the person who created the routine or webhook that started it |
  | `bot-dm` with `sourceConversationId` | whoever may read the source conversation **now** (removing someone from a group removes their access) |
  | `run` with no owner, `bot-dm` with neither source nor owner | nobody but the service token (`BOTYARD_API_TOKEN`); left out of lists |

  A `bot-dm` has no `ownerId` of its own: one is created per source conversation and pair of bots, with
  `sourceConversationId` set (link to it as "started from …" when the viewer can read the source).
- `GET /api/conversations` → `{ items }`, newest activity first (`lastMessageAt ?? createdAt`): the conversations the caller
  may read. Default: `direct` and `group` only. `?kind=run` / `?kind=bot-dm` / `?kind=direct` / `?kind=group` returns only that kind.
- `POST /api/conversations` `{ kind: "direct" | "group", botIds, title?, maxBotTurns?, memberIds?, memberEmails? }` → `Conversation`
  with `ownerId` = the caller. `direct` needs exactly one bot and **returns the caller's existing direct conversation
  with that bot** if there is one (`200` when reused, `201` when created); each person has their own. `group` answers
  `201`, needs ≥ 2 distinct bots, and may list other people in `memberIds` (user ids; unknown ids → 400) and/or
  `memberEmails` (addresses, case-insensitive; the owner is dropped from the list). An address that does not belong to
  an active account answers `400 unknown_email` "No one in this workspace has the address x." — the same for unknown
  and disabled accounts. Unknown bot ids → 400. `memberIds`/`memberEmails` on a direct conversation → 400.
- `PATCH /api/conversations/:id` `{ title?, botIds?, maxBotTurns?, memberIds?, memberEmails?, addMemberIds?, addMemberEmails? }`:
  **only fields present in the body change** (renaming a group keeps its members). botIds only for groups, ≥ 2.
  The member fields are only for groups, only by the owner, and are checked like those of `POST` (unknown ids → 400,
  unknown addresses → `400 unknown_email`, at most 50 other people):
  - `addMemberIds`/`addMemberEmails` **add** people to the list as it is when the change is saved; this is how to
    invite someone (the web client's "Add people" does it). People already in the chat, and the owner, are skipped.
    Someone who was in the chat when the request arrived and leaves before it is saved stays out, and two additions
    saved at the same time both land.
  - `memberIds`/`memberEmails` together **replace** the member list (`[]` empties it). A member who leaves, or an
    addition made elsewhere, between the caller's read and this write is overwritten, so do not use it to invite.
    People already in the chat whose account was deleted since may be sent back.
  - Sending both forms in one request → 400.
- `GET /api/conversations/:id/people` → `{ items: PersonSummary[] }` (`{ id, name }`): the owner first, then the members
  (for a `bot-dm`, the people of its source; for a `run`, its owner). A deleted account shows as "Deleted account".
  Readers only (404 otherwise). Use it to show names in group chats; members cannot list users.
- `DELETE /api/conversations/:id` → `{ ok: true }` (deletes its messages too). 409 while a bot is answering in it;
  403 for anyone but the owner (for a `bot-dm`, the owner of its source; ownerless direct and group chats: anyone who can read them).
  When the owner's account no longer exists, an admin may delete it too, without being able to read it.
- `POST /api/conversations/:id/leave` → `{ ok: true }`: a group member who is not its owner removes themselves (nobody
  else); the chat goes on for the others. The owner gets `409 owner_cannot_leave` ("…Delete it instead."); anyone
  who is not a member of that group, 404.
- Every route with a conversation id (get, patch, delete, people, messages, chat, stop, turn, approvals, checkpoints, compact, pins) answers 404 to anyone who may not read it.
- New conversations have `title: ""` until the first exchange, after which the server titles them (the bot's `title` model; demo: first words of the message) and publishes `conversation.changed`.
- `PUT /api/conversations/:id/tier` `{ tier: "simple" | "standard" | "complex" | null }` → `{ ok: true }` — **admins only**
  (403 for members), works on any conversation and returns no content. Pins (or with `null` unpins) the complexity tier.

## 8. Demo model cues (provider kind `mock`, model `demo`)

Key-less and deterministic, so the product works out of the box. It answers in the bot's voice and says it is the
demo model. In the latest message it reacts to: a `` `backticked command` `` or a line starting with `run ...`
(calls `computer_exec`, then summarises the output), `ask <BotName> ...` (calls `message_bot`), `use the <name> skill`
(calls `load_skill`), and `hand off to @Name` / `pass it to Name` (ends its answer with `@Name, over to you.`, which
triggers that bot in a group chat). In an eligible direct chat, `create a skill "Name": instructions`,
`create a routine "Name": prompt`, and `create a webhook "Name": prompt` exercise the creation tools. The demo creates manual routines.
Streaming speed: `BOTYARD_DEMO_DELAY_MS` (default 25 ms between chunks).

## 9. How history reaches the model

- With the compaction service running and the bot's policy allowing compaction (`compaction.enabled`, default on):
  the first message is a user turn **"[Botyard] Summary of the start of this conversation…"** holding the newest
  checkpoint's summary; then the pinned messages the checkpoint covers; then every message after the checkpoint.
  Tool outputs are shortened to `compaction.toolOutputChars` characters only in the messages a checkpoint kept (those
  written before it), in what the model sees (stored messages keep them whole). If the result is larger than the
  smallest context window among the models the turn may use, the server compacts first (`reason: "overflow"`) and
  rebuilds; if it is still too large, the oldest turns are dropped as below. After every turn a background compaction
  check is queued.
- **The prompt only grows at the end.** Providers cache a prompt by its exact beginning, so between two checkpoints
  nothing already sent may change: the system prompt carries no clock (each message from a person or from Botyard
  starts with its own stored time, `[Thu 2026-11-26 02:40 UTC]`), the summary is a message rather than part of the
  system prompt, and old tool output is cut at a checkpoint, not on a sliding window. Anthropic calls mark the end of
  the system prompt and the end of the prompt for caching; OpenAI calls carry a `prompt_cache_key` derived from the
  system prompt and first message. Each `RoutingDecision` records `cacheReadTokens` and `cacheWriteTokens`.
- **Reasoning summaries.** For a profile with `supports.reasoning`, every call asks the provider to return a summary
  of the model's reasoning: Anthropic `thinking: { type: "adaptive", display: "summarized" }` (only on models with
  adaptive thinking; it also returns the notes Claude writes between tool calls, which arrive as reasoning), OpenAI
  `reasoning.summary: "auto"`. The reasoning is done and billed either way. Providers count these settings as part
  of what they cache, so they depend only on the provider kind and the profile, never on the task, the step or the
  reader; changing a profile's `supports.reasoning` costs each open conversation one uncached call. Reasoning parts
  go back to the model exactly as they came, text and signature.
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
| `Message.parts[*]` (messages route, pin route) | `providerMetadata`, `callProviderMetadata` and any other `*ProviderMetadata` key; `custom` parts are dropped entirely |
| `data-botyard-status` part | `category`; `error` is the category sentence |
| `Conversation` (list, get, create, patch) | `pinnedTier`, `complexity` |
| `Checkpoint` (checkpoints list, compact, rebuild) | `model`, `tokensBefore`, `tokensAfter` (`MemberCheckpoint`) |
| `429 budget_exceeded` message | the amount and any mention of routing: "<Bot> cannot answer more today." |
| live events | `routing.decision`, `models.changed` |
| routes | `PUT /api/conversations/:id/tier` and `POST /api/models/policies/:id/preview` answer 403 |

Errors that reach other bots (`message_bot` tool errors) and routine/webhook runs use the plain category sentence for everyone.
The model's own text is not filtered, in its answer or in its reasoning summaries: a model may still describe itself.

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

## 12. Routines, webhooks, bots and installs: who owns what

- **Routines** (`/api/routines*`) and **webhook endpoints** (`/api/webhooks*`) carry `createdBy`. Lists return only the
  caller's own (admins: everyone's, including older ones with no creator, which only admins see). Every other route on
  someone else's routine or endpoint answers `404 not_found`.
- Their runs happen in `run` conversations owned by the creator (a webhook that targets a bot: the endpoint's creator;
  a webhook that targets a routine: the routine's creator). `RoutineRun.conversationId` and `WebhookDelivery.result.conversationId`
  link to them.
- An **admin looking at someone else's** routine sees the routine itself, and runs **without** `resultPreview` and
  `conversationId`. For someone else's endpoint: the endpoint, and deliveries with `request.headers` = `{}`,
  `request.bodyPreview` = `""`, and `result` without `summary` and `conversationId`. Show "Only the creator can see the content".
- Webhook endpoints with `signature.scheme: "none"` (also the default when `signature` is omitted) can only be created,
  or switched to, by an admin: members get `403 forbidden_field`. Members must choose a signing scheme.
- An endpoint may target only a routine its creator may see (`400 invalid_routine` "The selected routine does not exist."
  otherwise; admins may target any). At delivery time the routine must belong to the endpoint's creator, or the creator
  must be an admin; otherwise the delivery fails at once with "This webhook cannot run a routine that belongs to someone else."
- When a person's account is deleted their routines are disabled and their endpoints stop accepting requests (404);
  admins still see both. Runs still queued fail with "The person who created this routine no longer has an account."
- **Bots** carry `createdBy`. Everyone lists, reads, chats with and uses every bot and its computer; `PATCH` and `DELETE`
  need the creator or an admin (`403 not_owner`). Seeded bots have no creator: admin only. `createdBy` cannot be set by a request.
- **Installs** carry `installedBy`. Anyone may install a new item; changing an existing install (bots or secrets) or removing
  it needs whoever installed it or an admin (`403 not_owner`; older installs with no installer: admin only). Items that
  run on the server host (an MCP server with `runsOn: "host"`, or a bundle containing one) can only be installed by an
  admin (`403 forbidden`), whatever `BOTYARD_ALLOW_HOST_MCP` says.

## 13. Bot setup, choices and the periodic review

Nobody writes a bot's instructions. `Bot.instructions` is not sent to members and a member who sends it gets 403
`forbidden_field`; admins can read it and set it through the API only.

- **Setup.** A bot created without instructions has `setup.state: "pending"`. In a direct chat with someone who may
  manage it, it runs on generic first-run instructions that know only its name and role: it says what it assumes it
  is for, asks up to three questions, and calls **`finish_setup({ purpose, brief })`** when it knows enough. The
  `instruct` task's model then writes the instructions from the brief (if that model fails, the brief itself becomes
  the instructions); they apply from the next message. Anyone else talking to a pending bot gets a bot that says it
  is not set up yet. `POST /api/bots/:id/setup/restart` (creator or admin) clears the instructions and starts over.
- **The bot speaks first.** `POST /api/conversations/:id/kickoff` on an empty direct chat with a pending bot, called
  by someone who may manage it, stores a system notice and runs the bot's opening turn in the background; the answer
  arrives through live events. It returns `{ started: false }` in every other case. The web client calls it when such
  a chat is opened.
- **Choices.** In any attended chat a bot may call **`offer_choices({ question, options: [{ label, detail? }] })`**
  with two to five options. The call ends the turn. It is stored as a `tool-offer_choices` part
  (`state: "output-available"`); render it as buttons while it is the newest message of an idle chat. A pick is sent
  as an ordinary user message whose text is the option's `label`. The web composer also resolves a typed letter
  (`b`, `B.`), number (`2`), the option's text, or the start of exactly one option to that label.
- **Review.** Each stored message increments `conversation.review.pending` (admin-only field). When it reaches the
  policy's `review.everyMessages`, a job is queued to run after `review.quietSeconds` without a new message (or at
  once past `review.forceAfterMessages`). The `review` task's model answers two yes/no questions with a probability,
  through the provider's decisions endpoint when it has one (OpenAI, Anthropic) and in plain text otherwise:
  whether the bot's manager asked for a lasting change its instructions lack (asked only in the manager's own direct
  chat), and whether a summary would serve as well as the older messages (asked only above `review.minCompactTokens`).
  At or above the thresholds the instructions are rewritten (`setup.source: "review"`) or a checkpoint is written
  (`reason: "review"`). The outcome is kept in `conversation.review.last` as probabilities, never text.

## 14. Pages a bot draws (`show_html`)

In any conversation a person can read (not bot-to-bot), a bot may call **`show_html({ title, html })`** to show a
chart, table, diagram or mockup inline. The server only carries the HTML: it arrives as a `tool-show_html` part
(`state: "output-available"`, `input.html` up to 120,000 characters) and is stored like any other part.

**Treat `input.html` as hostile.** A bot can be steered by anything it read. Never put it into the app's own
document (`innerHTML`, a markdown renderer, a template). The web client shows it through three layers, and any
other client must do the equivalent or show the source as text:

1. **Sanitise to an allowlist** (`apps/web/src/features/chat/htmlFrame/sanitize.ts`). No element or attribute that
   can name a host survives, because browsers act on some of them outside any content policy (`<link rel=prerender>`
   is fetched; a navigation attempt opens a connection before it is refused). Links become plain data.
2. **A sandboxed frame with its own origin** (`sandbox="allow-scripts"`, never `allow-same-origin`), given the page
   as `srcdoc`, whose own policy is `default-src 'none'` with exactly one script allowed by hash: the few lines that
   report the page's height and hand link clicks to the app. No script the bot wrote runs; nothing loads from the
   network; images and fonts must be `data:` URLs.
3. **The app's policy keeps `frame-src 'none'`**, so the frame cannot be navigated anywhere.

The frame talks to the app with two messages only (`{ botyardFrame: "size", height }` and
`{ botyardFrame: "link", href }`); the app accepts them from that frame's window alone, clamps the height, and
shows a link's address for the person to open rather than opening it. `docs/security/html-frame.md` has the threat
model and how to run the attack suite.

## 15. Sending a message while a bot is answering

A conversation runs one turn at a time. A message sent during a turn is not refused: by default it **steers** the
turn. The bot gets it as a user message at its next step boundary (after the model call and tool calls under way,
never in the middle of one) and carries on in the same turn and the same stream. If the bot was giving its final
answer, the turn continues with one more step instead of ending.

`POST /api/chat` answers **`202 { waiting: Message }`** instead of a stream: the message as accepted, under a
*waiting id* (`wait_…`), with `createdAt` (the time it was sent), the usual `data-botyard-client-id` part and
`{ type: "data-botyard-waiting", data: { mode: "steer" | "queue", addressed: string[], ownTurn?: true } }`. `message.created` is
published with that id, and the messages route lists it under `waiting` until a turn takes it. Show it at once, after
the newest message, as sent but not yet read.

`whenBusy` (request body) chooses what happens when a bot is answering. It changes nothing when the chat is idle.

| `whenBusy` | |
|---|---|
| `steer` (default) | the bot reads it at its next step |
| `queue` | the bot reads it after it has finished its current answer (its next reply with no tool call), then continues in the same turn |
| `refuse` | `409 turn_in_progress`, nothing is stored (for scripts that want one request per turn) |

**A different choice about the computer.** The tools of a running turn are fixed. A message for the answering bot
whose `useComputer` differs from that turn's (the choice it was started with, even when that bot has no computer: the
choice also covers the bots it asks) is not handed to it: it waits and is answered in a turn of its own (with
or without the computer, as it asked) once the current one ends, and so is every later message for that bot, so they
are answered in the order they were sent. Such messages carry `ownTurn: true` in `data-botyard-waiting`, in the `202`
and in the `waiting` list (which says what the turn running *now* will do: refetch on `message.created` and
`bot.working`). Say so instead of "at its next step". Waiting messages that agree with each other are answered
together; a run of them that chose differently starts the next round.

`detached: true` (request body) asks for the `202` whatever the chat is doing: a client that believes a bot is
answering (it may have just finished) reads no stream. If the chat is idle the message is taken as if a turn had
just ended: it starts a turn on the server, or waits for a pending approval.

**When the turn takes it**, the stream carries `{"type":"steering-message","id":"<waiting id>","parts":[…]}` before
the `start-step` of the step that received it (`parts` are the text and file parts as sent), and `useChat` puts a
`steering-message` part at that place in the assistant message. Render it as the person's message between the bot's
parts. Clients that hold no stream see nothing until the turn ends.

**What is stored.** A steered turn is stored when it ends as several messages, in the order the model saw them: the
bot's parts up to the message (`role: "assistant"`, under the id the stream announced), the person's message
(`role: "user"`, its own `createdAt`, a new id, `userId`, `data-botyard-client-id`), the bot's parts after it (a new
assistant message, `createdAt` = when the message joined). The waiting entry disappears in the same write. No stored
message contains a `steering-message` part, and each message's `meta` counts only its own model calls. After the
stream ends, refetch and replace as usual (§2): the one streamed message becomes those messages.

**Nothing is lost.** A message the running turn could not take is stored after the turn's answer and **starts the
next turn by itself**, on the server (`bot.working`, `message.created`, like a group follow-up; several waiting
messages are answered together). That happens when the turn ended first, reached its step limit (the limit counts
from the person's last message, so a steered turn gets a fresh allowance), ended by offering choices, or failed.
A waiting message outlives its server: the next turn in the conversation, whoever starts it, stores what waited first.

| situation | what happens to a message sent meanwhile |
|---|---|
| direct chat, bot answering (the streamed turn, the bot's opening turn, an approval continuation, a turn started by a waiting message) | steers that turn, as above |
| **Stop** | Stop still stops. What was waiting and unread is stored after the stopped answer and is **not** answered; the bot reads it with the person's next message. Messages the bot had already read stay where they were read |
| the turn ends by asking for a **tool approval** | the message keeps waiting (it stays under `waiting`) and does not close the approval. When the last pending approval is answered, the continuing turn reads the tool's result (or the denial), then the message. A message sent *after* the turn ended closes the approval as before (§4) and is preceded by anything still waiting |
| the turn ends by **offering choices** (§13) | `offer_choices` still ends the turn; the message starts the next one, as the person's answer |
| **group chat** | steers only when it names the answering bot and no other (`mentions`, else @Names; `data.addressed` shows what the server resolved). A message naming one bot that is still due to answer in this round is read by that bot when its turn starts. Any other message waits until the bots have finished with the message before (the streamed answer and its follow-ups), then is handled like any new message: `mentions`, @Names or the router decide who answers, and `maxBotTurns` counts afresh |
| **unattended runs** (`run` conversations) | people cannot post there (`400 read_only`), so a run is never steered. A run asked to continue a conversation in use waits for it (up to 5 minutes, then fails with `turn_in_progress`) |
| **bot-to-bot** (`bot-dm`) | a bot's message is a request for a reply, so it never joins a turn under way: a second `message_bot` to the same bot waits until the first is answered (up to 5 minutes), then gets its own turn. People cannot post there |

**Several server processes.** A waiting message is a document in the conversation's partition, written only if the
turn's lock is still held (one transaction). The process running the turn reads that partition when each step ends,
so it does not matter which process accepted the message; the one that ends a turn looks again after releasing the
lock, so a message that arrived at that moment is answered. A new message first waits up to 150 ms for a turn that
is just finishing, so that it gets an ordinary streamed answer rather than a turn of its own on the server.

**The prompt still only grows** (§9). The model receives the message as `[<time sent>]` + its parts, exactly what a
later turn builds from the stored message, and the stored order is the order it was sent in. A steer therefore adds
to the end of what the provider has cached and changes nothing before it; it costs the tokens of the message itself.

## Images from the bot's computer

In a human-readable chat with computer use enabled, `computer_show_image({ path, alt })`
publishes a PNG from the current bot's leased VM to this conversation. The bot's disk is
shared across its conversations. Everyone who can read the destination conversation can
see the published image. The tool result contains `{ imageId, alt, width, height, bytes }`.
The stored copy remains available after the VM stops and is deleted with the chat.

`GET /api/conversations/:id/images/:imageId` serves the re-encoded PNG to current readers
with private, no-store caching. A missing image or inaccessible conversation returns 404.
Clients use their authenticated API fetch and display the resulting blob. No guest URL or
storage credential is needed. Input and output are limited to 5 MiB. Supported PNGs are
static and non-interlaced, with up to 4,194,304 pixels and at most 8192 pixels per side.
The decoder applies EXIF rotation and mirroring to the pixels. It converts profiled colors
to sRGB and preserves numeric gamma and chromaticity when those define the source colors.
Chat stores an 8-bit preview. EXIF, embedded profiles and text are removed. Animated PNGs
require the bot to export one frame. HDR PNGs require an SDR sRGB export.
If a freshly encoded preview exceeds 5 MiB, the server tries an exact palette of up to
256 RGBA colors. If that cannot fit, the tool reports the encoded size and dimensions.
