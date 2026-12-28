/**
 * The HTTP contract between the server and its clients (web, desktop, mobile).
 *
 * Conventions
 * - JSON in, JSON out. Timestamps are epoch milliseconds.
 * - Lists return `{ items: T[], cursor?: string }`; pass `?cursor=` for the next page.
 * - Errors return a non-2xx status and `{ error: { code: string, message: string, details?: object } }`.
 * - Every /api route needs a signed-in user: a session cookie (browsers) or `Authorization: Bearer <session token>`
 *   (desktop and mobile apps). The server's BOTYARD_API_TOKEN, when set, is also accepted as a bearer and acts as an admin
 *   (for scripts). Public exceptions: /api/health, /api/auth/config, /api/auth/login, /api/auth/setup,
 *   /api/auth/oidc/*, /api/auth/exchange, /api/library/download/:token, and /hooks/*.
 * - Two roles (see management.ts). Routes marked [admin] answer 403 `forbidden` to members. Members also get reduced
 *   shapes wherever models could show: bots as `MemberBot`, messages and the chat stream without model, provider, token
 *   or routing metadata, and no admin-only live events.
 * - Conversations belong to the person who started them. People see their own conversations and the group chats they
 *   are members of; anything else answers 404. Admins get no extra access to conversation text.
 *
 * Routes (owner module in brackets)
 *
 * [settings]
 *   GET    /api/health                               -> Health
 *   GET    /api/health/live                          -> Health
 *   GET    /api/health/ready                         -> Health
 *   GET    /api/features                             -> WorkspaceFeatures
 *   GET    /api/settings                             -> SettingsView                      [admin]
 *   GET    /api/settings/setup                       -> SetupReport                       [admin] (runs the checks of `botyard doctor`: it reaches
 *                                                       the stores, the public address and the identity provider)
 *   POST   /api/settings/storage/test                -> StorageTestResult                 [admin]
 *   GET    /api/settings/secrets/status              -> SecretInventory                   [admin]
 *   POST   /api/settings/secrets/rotate              -> SecretRotationReport              [admin]
 *   GET    /api/metrics                              -> text/plain Prometheus exposition  [admin]
 *   GET    /api/audit                                -> { items: AuditEvent[] }           [admin]
 *   GET    /api/events                               -> text/event-stream of WorkspaceEvent (`data: <json>`); named events `ready`, `ping`,
 *                                                       and `signed-out` (the session ended: sign in again, do not reconnect)
 *
 * [auth]  (types in management.ts)
 *   GET    /api/auth/config                          -> AuthConfig                        (public; ?origin=<the page's origin> fills in origins.pageAccepted)
 *   POST   /api/auth/setup           SetupInput      -> LoginResult                       (public; only while no user exists)
 *   POST   /api/auth/login           LoginInput      -> LoginResult                       (public; throttled)
 *   POST   /api/auth/logout                          -> { ok: true }
 *   POST   /api/auth/logout-all                      -> { ok: true }                      (ends every session of the caller)
 *   GET    /api/auth/me                              -> PublicUser
 *   PATCH  /api/auth/me              AccountPatch    -> PublicUser
 *                                                                                          (name, password, and `preferences` such as timeFormat, merged)
 *   GET    /api/auth/me/picture                      -> the caller's profile picture       (404 when there is none)
 *   PUT    /api/auth/me/picture      image bytes     -> PublicUser                        (PNG, JPEG or WebP; at most MAX_PICTURE_BYTES and
 *                                                                                          MAX_PICTURE_PIXELS a side; the type is read from the bytes)
 *   DELETE /api/auth/me/picture                      -> PublicUser
 *   GET    /api/auth/oidc/start                      -> 302 to the identity provider      (public, throttled; ?redirect=<path or app deep link>;
 *                                                       an app deep link also needs ?challenge=<base64url SHA-256 of its verifier>)
 *   GET    /api/auth/oidc/callback                   -> 302 back to the app               (public; sets the cookie, or passes a one-time code to a deep link)
 *   POST   /api/auth/exchange        ExchangeInput   -> LoginResult                       (public; trades the one-time code, which needs the verifier it was issued for)
 *   GET    /api/users                                -> { items: PublicUser[] }           [admin]
 *   POST   /api/users                UserInput       -> PublicUser                        [admin]
 *   PATCH  /api/users/:id            UserPatch       -> PublicUser                        [admin]
 *   DELETE /api/users/:id                            -> { ok: true }                      [admin]
 *   GET    /api/users/:id/picture                    -> that person's profile picture      [admin]
 *   DELETE /api/users/:id/picture                    -> PublicUser                        [admin]
 *
 * [models]  (types in management.ts; every route is [admin])
 *   GET    /api/models/profiles                      -> { items: ModelProfile[] }
 *   POST   /api/models/profiles      ModelProfileInput -> ModelProfile
 *   PATCH  /api/models/profiles/:id  ModelProfilePatch -> ModelProfile                (`price: null` goes back to the provider's published price)
 *   DELETE /api/models/profiles/:id                  -> { ok: true }                      (409 while a policy lists it)
 *   GET    /api/models/policies                      -> { items: ModelPolicy[] }
 *   POST   /api/models/policies      ModelPolicyInput -> ModelPolicy
 *   GET    /api/models/policies/:id                  -> ModelPolicy
 *   PATCH  /api/models/policies/:id  ModelPolicyPatch -> ModelPolicy                      (optional ?ifUpdatedAt=<the policy's updatedAt as read>:
 *                                                       if the stored policy's updatedAt differs, nothing is written and the answer is
 *                                                       412 { error: { code: "precondition_failed", message } }; GET the policy for the
 *                                                       newer version. A value that is not an integer answers 400 `invalid_request`. Every
 *                                                       write moves updatedAt forward, so it serves as the version. Without the parameter
 *                                                       the last write wins)
 *   DELETE /api/models/policies/:id                  -> { ok: true }                      (409 for the default, or while a bot uses it)
 *   POST   /api/models/policies/:id/default          -> ModelPolicy                       (makes it the workspace default)
 *   POST   /api/models/policies/:id/preview PolicyPreviewInput -> PolicyPreview
 *   POST   /api/models/quick-setup   QuickSetupInput -> QuickSetupResult                  (idempotent preset profiles + default policy setup)
 *   GET    /api/routing/decisions                    -> { items: RoutingDecision[], cursor? }   (newest first; ?botId, ?tier, ?profileId, ?task, ?conversationId,
 *                                                       ?userId (the person a call is counted for; `none` for nobody), ?provider, ?model, ?since and ?until in epoch ms)
 *   GET    /api/routing/decisions/:id                -> RoutingDecision
 *   GET    /api/routing/summary                      -> RoutingSummary                    (?days=7)
 *   GET    /api/usage                                -> UsageReport                       (types in usage.ts; ?from and ?to as YYYY-MM-DD in UTC, ?bucket=hour|day|month|all,
 *                                                       ?by=user,bot,model,provider,task; filters ?userId (`none` for nobody), ?botId, ?provider, ?model, ?task)
 *   GET    /api/usage/subjects/:kind/:id             -> UsageSubjectMonth                 (kind `user` or `bot`; ?month=YYYY-MM, default the current one)
 *   GET    /api/routing/checkpoints                  -> { items: CheckpointInfo[] }       (?conversationId=; sizes and model only, never the summary text)
 *   PUT    /api/conversations/:id/tier { tier: ComplexityTier | null } -> { ok: true }    (pin or unpin; metadata only, works on any conversation)
 *
 * [bots]
 *   GET    /api/providers                            -> { items: PublicProvider[] }       (all /api/providers routes are [admin])
 *   POST   /api/providers            ProviderInput   -> PublicProvider
 *   PATCH  /api/providers/:id        ProviderPatch   -> PublicProvider
 *   DELETE /api/providers/:id                        -> { ok: true }
 *   POST   /api/providers/:id/test                   -> ProviderTestResult
 *                                                                                          (checks the address and the saved key without spending tokens. `code`: ok,
 *                                                                                          key_not_checked (an OpenAI-compatible server that answers without a key),
 *                                                                                          key_limited (the key works but may not list models), no_key, key_rejected, no_credit,
 *                                                                                          rate_limited, timeout, unreachable, bad_response, provider_error)
 *   GET    /api/providers/:id/models                 -> { items: ProviderModel[] }        (OpenRouter: only the models the key's account settings allow)
 *   POST   /api/providers/openrouter/connect        OpenRouterConnectInput -> OpenRouterConnectStart
 *                                                                                          (starts OpenRouter's sign-in, which ends in an API key; good for 10 minutes)
 *   POST   /api/providers/openrouter/connect/finish OpenRouterConnectFinish -> PublicProvider
 *                                                                                          (trades the code once, for the person who started it, and stores the key)
 *   (Bots: admins get `Bot`; members get `MemberBot`. A member's POST or PATCH that carries `routing`,
 *    `modelPolicyId` or `pinnedTier` answers 403 `forbidden_field`; a bot they create uses the default policy.)
 *   GET    /api/bots                                 -> { items: Bot[] }                  (archived bots included, with `archived` set, so their names still resolve)
 *   POST   /api/bots                 BotInput        -> Bot
 *   GET    /api/bots/:id                             -> Bot
 *   PATCH  /api/bots/:id             BotPatch        -> Bot                               (409 `archived` while the bot is archived)
 *   DELETE /api/bots/:id                             -> { ok: true }                      (deletes for good, archived or not)
 *   POST   /api/bots/:id/archive                     -> Bot                               (creator or admin. Stops its computer with a snapshot and
 *                                                                                          pauses its routines. Idempotent: again on an archived bot
 *                                                                                          keeps the first `archived` and finishes any undone step)
 *   POST   /api/bots/:id/restore    BotRestore      -> Bot                               (creator or admin. Turns back on the routines the archive
 *                                                                                          paused. Idempotent; 404 once `archived.purgeAt` has passed;
 *                                                                                          409 `changed` when `archivedAt` no longer matches)
 *   An archived bot answers nobody. `POST /api/chat` to it, and approving one of its tool calls, answer 409
 *   `bot_archived` (in a group chat it is skipped, and the 409 comes only when every bot is archived);
 *   kickoff answers `{ started: false }`; `message_bot` to it fails with a sentence; a new group chat
 *   with it, or adding it to one, is 409 `bot_archived`. Opening the direct chat with it still works, so
 *   its history can be read. Routine and webhook runs are accepted as usual (they are queued) and the
 *   run fails with the same sentence. Turning on a routine of an archived bot is 409 `bot_archived`.
 *   Archiving stops a turn it is answering. Its name stays taken until it is deleted. Bots are deleted
 *   for good at `archived.purgeAt` (`BOT_ARCHIVE_RETENTION_MS` after archiving). A DELETE first sets
 *   `archived.purgeAt` to now, so from then on it cannot be restored, and the purge finishes a delete
 *   that stopped part-way.
 *   A group chat with a deleted bot in it (or one whose `archived.purgeAt` has passed) is read-only for
 *   good, for the bots still in it too: `POST /api/chat`, approving a tool call and changing its `botIds`
 *   answer 409 `read_only`. It can still be read, renamed and deleted. Deleting stops a turn running there.
 *   POST   /api/bots/:id/setup/restart               -> Bot                               (creator or admin: back to the first-run instructions)
 *
 * [chat]
 *   GET    /api/conversations                        -> { items: ConversationListItem[], cursor? }
 *            Newest activity first, paged from the caller's inbox (`keys.inbox`): ?limit (default CONVERSATION_PAGE_SIZE,
 *            at most CONVERSATION_PAGE_MAX) and ?cursor. ?kind=direct|group (default: both), bot-dm or run.
 *            ?shared=1 lists the ownerless direct and group chats from before accounts instead (the INBOX_WORKSPACE inbox;
 *            `unread` is always 0 there). A page may hold fewer than `limit` items (an entry whose conversation is gone, or
 *            whose kind does not match ?kind within its group, is skipped); keep going while `cursor` is present.
 *   POST   /api/conversations/:id/read               -> { ok: true }   (readers; sets the caller's unread count to 0)
 *   POST   /api/conversations        ConversationInput -> Conversation
 *   GET    /api/conversations/:id                    -> Conversation
 *   PATCH  /api/conversations/:id    ConversationPatch -> Conversation
 *   DELETE /api/conversations/:id                    -> { ok: true }                      (its owner; an admin too when the owner's account is gone)
 *   POST   /api/conversations/:id/leave              -> { ok: true }                      (a group member who is not its owner; removes only the caller)
 *   GET    /api/conversations/:id/messages           -> { items: Message[], cursor? }  (oldest first; ?limit, ?cursor)
 *   GET    /api/conversations/:id/images/:imageId    -> image/png | image/jpeg  (conversation readers; 404 if missing or inaccessible)
 *   GET    /api/conversations/:id/browser            -> ScreenSession | null    (conversation readers)
 *   GET    /api/conversations/:id/browser/stream     -> application/vnd.botyard.frames (conversation readers; controller-only during human takeover)
 *   POST   /api/conversations/:id/browser/control    BrowserControlInput -> ScreenSession | { session, disclosure } (participants; bot-profile: +mayManage)
 *   POST   /api/conversations/:id/browser/input      BrowserInputRequest -> { ok: true, epoch: number } (current controller only; body never logged)
 *   GET    /api/conversations/:id/files/:fileId      -> the file a bot shared with computer_share_file, always as an attachment
 *                                                       (conversation readers; honours one `Range`, 206/416; 404 if missing or inaccessible)
 *   POST   /api/chat                 ChatRequest     -> AI SDK UI message stream (what `useChat` + DefaultChatTransport consume)
 *   GET    /api/approvals                            -> { items: PendingApprovalItem[] }   (pending approvals and human takeovers visible to the caller)
 *   POST   /api/conversations/:id/approvals ApprovalInput -> { ok: true }   (answers a pending tool approval)
 *   POST   /api/conversations/:id/approvals/cancel ApprovalCancelInput -> { ok: true }   (cancels a paused background run's pending action)
 *   POST   /api/conversations/:id/stop               -> { stopped: boolean }              (participants; stops the turn running in the conversation, from any
 *                                                                                          device and on whichever server process runs it; false when none is.
 *                                                                                          Closing the chat stream's connection does not stop a turn.)
 *   GET    /api/conversations/:id/turn               -> { active: boolean, botId?: string } (participants; whether a turn is running, and the bot answering now)
 *   POST   /api/conversations/:id/kickoff            -> { started: boolean }              (an empty direct chat with a bot in setup, opened by
 *                                                                                          someone who may manage it: the bot speaks first. Also starts it again
 *                                                                                          while the chat holds only the setup notice and replies that failed, so a
 *                                                                                          client can retry; fails with not_configured, budget_exceeded or bot_archived)
 *   GET    /api/conversations/:id/people             -> { items: PersonSummary[] }        (participants; the owner and members, by name)
 *   GET    /api/conversations/:id/checkpoints        -> { items: Checkpoint[] }           (participants; newest first; members get `MemberCheckpoint`, here and below.
 *                                                                                          ?limit=n: only the newest n, a whole number of at least 1 with no upper bound; without it,
 *                                                                                          the whole chain. Any other value (0, 1.5, empty) is 400 invalid_request, checked after
 *                                                                                          access, so a non-participant still gets 404. 409 invalid_chain if a checkpoint it has to
 *                                                                                          read is missing; a limit that stops before the gap still answers.)
 *   POST   /api/conversations/:id/compact            -> Checkpoint                        (participants; compacts now, 409 if there is nothing to compact)
 *   PUT    /api/conversations/:id/messages/:messageId/pin { pinned: boolean } -> Message  (participants)
 *   POST   /api/conversations/:id/checkpoints/rebuild -> Checkpoint                       (participants; recomputes the newest checkpoint from the original messages only)
 *
 * [voice]   (types in voice.ts; participants only; members never see provider/model details)
 *   GET    /api/conversations/:id/voice/status       -> VoiceStatus                       (?botId= optional for direct chats, required/default-first for group)
 *   POST   /api/conversations/:id/voice/sessions     VoiceSessionCreateInput -> VoiceSessionResponse  (201; mints live session / SDP answer)
 *   POST   /api/conversations/:id/voice/sessions/:sessionId/transcript VoiceTranscriptInput -> { message: Message, duplicate: boolean }
 *   POST   /api/conversations/:id/voice/sessions/:sessionId/tools VoiceToolCallInput -> VoiceToolCallResult
 *   POST   /api/conversations/:id/voice/sessions/:sessionId/answer VoiceAnswerInput -> { started: boolean }
 *                                                                                         (hanging up before the bot answered a spoken turn: the bot answers it in the text chat,
 *                                                                                          as a turn nobody streams. `started: false` when the turn was answered or a bot is busy.)
 *   DELETE /api/conversations/:id/voice/sessions/:sessionId -> { ok: true }
 *   GET    /api/voice/usage                          -> VoiceUsageSummary                 [admin] (?day=YYYY-MM-DD UTC; separate voice spend tracker)
 *
 * Ownership (see `mayManage` in management.ts)
 *   Bots: everyone may list, chat with and use a bot. PATCH, DELETE and force-stopping its computer need its creator or an admin (403 `not_owner`).
 *   Routines and webhooks: visible only to their creator and to admins (404 otherwise). Run conversations belong to the creator.
 *   Webhook endpoints with signature scheme `none` can only be created or switched to by an admin (403 `forbidden_field`).
 *   Marketplace installs: anyone may install; changing an install's secrets or removing it needs whoever installed it or an admin.
 *   Items that run on the server host (`mcp.runsOn: "host"`) can only be installed by an admin.
 *
 * [coordinator]   (members get computers through `forMemberComputer`: lease holders and host details removed)
 *   GET    /api/computers                            -> { items: Computer[] }
 *   GET    /api/computers/:id                        -> Computer
 *   POST   /api/bots/:id/computer/start { cold?: boolean, discardDirty?: boolean } -> Computer
 *   POST   /api/computers/:id/stop   { force?: boolean, snapshot?: boolean } -> Computer
 *   POST   /api/computers/:id/restart { force?: boolean, snapshot?: boolean, cold?: boolean, discardDirty?: boolean } -> Computer
 *   POST   /api/computers/:id/snapshot               -> Computer
 *   POST   /api/computers/:id/update { force?: boolean } -> ComputerUpdate   (409 `leased` while in use unless force; force needs the bot's creator or an admin)
 *   GET    /api/computers/:id/backups                -> ComputerBackups   ({ configured, retentionDays?, items } newest first)
 *   POST   /api/computers/:id/backups/:backupId/restore -> Computer   (bot's creator or an admin; 409 `leased` unless stopped or failed)
 *   POST   /api/computers/:id/exec   { command: string, timeoutMs?: number } -> ExecResult   (takes a short lease)
 *   GET    /api/computers/events                     -> { items: ComputerEvent[] }   (newest first; ?limit, ?computerId)
 *   GET    /api/coordinator/policy                   -> CoordinatorPolicy
 *   PUT    /api/coordinator/policy   CoordinatorPolicy -> CoordinatorPolicy             [admin]
 *
 * [routines]
 *   GET    /api/routines                             -> { items: Routine[] }
 *   POST   /api/routines             RoutineInput    -> Routine
 *   GET    /api/routines/:id                         -> Routine
 *   PATCH  /api/routines/:id         RoutinePatch    -> Routine
 *   DELETE /api/routines/:id                         -> { ok: true }
 *   POST   /api/routines/:id/run                     -> RoutineRun   (manual run, queued)
 *   GET    /api/routines/:id/runs                    -> { items: RoutineRun[], cursor? }   (newest first)
 *   POST   /api/routines/describe-cron { cron: string, timezone?: string } -> { valid: boolean, description: string, next: number[] }
 *
 * [webhooks]
 *   GET    /api/webhooks                             -> { items: PublicWebhookEndpoint[] }
 *   POST   /api/webhooks             WebhookInput & { idempotencyKey?: string }
 *          -> PublicWebhookEndpoint & { secret?: string, secretShown?: boolean }   (201; secret shown once)
 *          (optional idempotency key, in the `Idempotency-Key` header or the `idempotencyKey` field: 1 to 255
 *          printable ASCII characters without spaces. A header that breaks this, or one that differs from the
 *          field, is 400 `invalid_idempotency_key`; a field that breaks it fails body validation, 400 `invalid_request`.
 *          It is scoped to the caller and remembered for 24 hours. The first create with a key answers with
 *          `secret` and `secretShown: true`. A repeat with the same key and the same input answers 201 with
 *          the endpoint that create made, `secretShown: false`, no `secret` (it is never shown again; rotate
 *          it to get a usable one) and `Idempotent-Replayed: true`. A supplied `secret` must equal the
 *          endpoint's current one to replay. The same key with other input is 409 `idempotency_key_conflict`,
 *          and after that endpoint was deleted 409 `idempotency_key_used`. Without a key every request
 *          creates an endpoint and the answer has no `secretShown`.)
 *   GET    /api/webhooks/:id                         -> PublicWebhookEndpoint
 *   PATCH  /api/webhooks/:id         WebhookPatch    -> PublicWebhookEndpoint
 *   DELETE /api/webhooks/:id                         -> { ok: true }
 *   POST   /api/webhooks/:id/rotate-secret           -> { secret: string }
 *   GET    /api/webhooks/:id/deliveries              -> { items: WebhookDelivery[], cursor? }   (newest first)
 *   GET    /api/webhooks/:id/deliveries/:deliveryId  -> WebhookDelivery
 *   POST   /api/webhooks/:id/deliveries/:deliveryId/retry -> WebhookDelivery
 *          (optional `If-Match: "<attempts>-<processedAt>"` names the failure being retried; a repeat
 *          of a retried failure starts nothing and answers 200 with `Idempotent-Replayed: true`;
 *          a tag naming no failure of this delivery is 412)
 *   POST   /hooks/:endpointId                        -> WebhookAck   (public ingest; no API token)
 *
 * [library]   (every route acts on the signed-in person's own Library; nobody else's, admins included)
 *   GET    /api/library                              -> { items: LibraryFile[], cursor? }   (newest first; ?q= filters by name)
 *   GET    /api/library/usage                        -> LibraryUsage
 *   POST   /api/library?name=<file name>             raw body, Content-Type kept -> LibraryFile   (201; 413 `too_large`, 507 `quota_exceeded`)
 *   GET    /api/library/:id                          -> LibraryFile
 *   GET    /api/library/:id/content                  -> the bytes (Range supported; Content-Disposition attachment)
 *   POST   /api/library/:id/link                     -> LibraryLink   (a download link that works without a session, for apps signed in
 *                                                       with a bearer token: opened in the system browser instead of read into memory)
 *   GET    /api/library/download/:token              -> the bytes, as /content   (public; the token is the authority: it names one file
 *                                                       of one owner, expires after a few minutes, and stops working once the file is gone)
 *   PATCH  /api/library/:id          LibraryPatch    -> LibraryFile   (rename, pin or unpin; unpinning sets a fresh expiry)
 *   DELETE /api/library/:id                          -> { ok: true }
 *   POST   /api/library/:id/send     LibrarySend     -> LibrarySendResult   (403 `forbidden` for a destination the person may not use;
 *                                                       409 `exists` when the target file is already there; 400 `invalid_folder`)
 *   GET    /api/destinations                         -> { items: PublicDestination[] }   (those the person may send to)
 *
 * [marketplace]
 *   GET    /api/marketplace/items                    -> { items: MarketplaceItemSummary[] }   (?type, ?q, ?category)
 *   GET    /api/marketplace/items/:id                -> MarketplaceItem & { install?: PublicInstall }
 *   DELETE /api/marketplace/items/:id                -> { ok: true }   (a tool server added from a chat, `bot-mcp-…`; its adder or an admin,
 *                                                       only while it is not installed: 409 `installed`; other items 404)
 *   POST   /api/marketplace/refresh                  -> { registries: RegistryReport[] }   [admin] (re-fetches BOTYARD_REGISTRIES)
 *   GET    /api/installs                             -> { items: PublicInstall[] }
 *   PUT    /api/installs/:itemId     InstallInput    -> PublicInstall   (idempotent: installs or updates)
 *   GET    /api/installs/:itemId/grants              -> InstallGrants   (what puts it on bots and what DELETE would do; type lives in the marketplace module for now)
 *   DELETE /api/installs/:itemId                     -> { ok: true }
 *   GET    /api/bots/:id/capabilities                -> { skills: { itemId, name, description }[], mcpServers: { itemId, name, transport }[] }
 *
 * [notifications]   (every route acts on the signed-in person's own notification channels)
 *   GET    /api/notifications/channels               -> { items: PublicNotificationChannel[] }
 *   POST   /api/notifications/channels NotificationChannelInput -> PublicNotificationChannel   (web-push is one channel per push endpoint: 201 when new, 200 with the existing channel, updated, when the endpoint is already saved)
 *   PATCH  /api/notifications/channels/:id NotificationChannelPatch -> PublicNotificationChannel   (pushSubscription may renew a web-push channel's keys; another endpoint answers 409 push_endpoint_changed)
 *   DELETE /api/notifications/channels/:id           -> { ok: true }
 *   POST   /api/notifications/channels/:id/test      -> { ok: boolean, message: string }   (a web-push channel whose subscription the push service reports gone is deleted; ok is false)
 *   GET    /api/notifications/vapid-key              -> { publicKey: string }
 *
 * [memory]   (layered structured memory: user is private to caller, bot is readable by all & editable by bot manager, workspace is readable by all & editable by admins)
 *   GET    /api/memory/user                          -> MemoryListResponse                (?q=, ?tag=, ?pinned=1, ?limit=)
 *   POST   /api/memory/user          MemoryEntryInput -> MemoryEntry                      (201; 507 `quota_exceeded`)
 *   GET    /api/memory/user/:id                      -> MemoryEntry
 *   PATCH  /api/memory/user/:id      MemoryEntryPatch -> MemoryEntry                      (412 `precondition_failed` when `ifRevision` differs)
 *   DELETE /api/memory/user/:id                      -> { ok: true }                      (?ifRevision=, 412 `precondition_failed`)
 *   GET    /api/memory/bots/:botId                   -> MemoryListResponse                (?q=, ?tag=, ?pinned=1, ?limit=)
 *   POST   /api/memory/bots/:botId   MemoryEntryInput -> MemoryEntry                      (bot creator or admin; 403 `not_owner`, 409 `archived`)
 *   GET    /api/memory/bots/:botId/:id               -> MemoryEntry
 *   PATCH  /api/memory/bots/:botId/:id MemoryEntryPatch -> MemoryEntry                    (bot creator or admin; 403 `not_owner`, 409 `archived`)
 *   DELETE /api/memory/bots/:botId/:id               -> { ok: true }                      (?ifRevision=; bot creator or admin; 403 `not_owner`, 409 `archived`)
 *   GET    /api/memory/workspace                     -> MemoryListResponse                (?q=, ?tag=, ?pinned=1, ?limit=)
 *   POST   /api/memory/workspace     MemoryEntryInput -> MemoryEntry                      [admin]
 *   GET    /api/memory/workspace/:id                 -> MemoryEntry
 *   PATCH  /api/memory/workspace/:id MemoryEntryPatch -> MemoryEntry                      [admin]
 *   DELETE /api/memory/workspace/:id                 -> { ok: true }                      (?ifRevision=) [admin]
 *   A PATCH that only pins or unpins keeps the entry's `source`; changing title, content or tags makes it `manual` by the caller.
 *   Bot and workspace entries come back without `source.userId` / `source.conversationId` unless the caller is an admin,
 *   the person the entry came from, or (bot memory) the bot's manager.
 *
 * [internal]   (between server processes that share one store; not for clients)
 *   POST   /internal/events/wake     { from, keys, at } -> 204   (public: signed with the secret key in `x-botyard-signature`;
 *          403 `invalid_signature` when unsigned or signed more than 60 s away; shared live events, see docs/RUNNING.md)
 */
import { z } from "zod";
import {
  Bot,
  Conversation,
  LibraryFile,
  MarketplaceItem,
  MemoryEntry,
  NotificationChannelKind,
  NotificationWebhookFormat,
  OpenRouterRouting,
  Provider,
  Routine,
  WebhookEndpoint,
  WebhookIdempotency,
  WebhookSignature,
  type PublicInstall,
  type PublicWebhookEndpoint,
} from "./domain.ts";
import type { TokenPrice } from "./pricing.ts";
import type { ModelPolicy, ModelProfile } from "./management.ts";
import type { MemoryUsage } from "./services.ts";

export interface ApiError {
  /** `details` carries facts a client can act on, for some codes (see `ForbiddenOriginDetails`). */
  error: { code: string; message: string; details?: Record<string, unknown> };
}

/**
 * `error.details` of a 403 `forbidden_origin`: a browser page on an address the
 * server does not accept sent a sign-in, setup or code exchange request.
 */
export interface ForbiddenOriginDetails {
  /** The page's address as the browser sent it, or null when it sent none (or not a usable one). */
  origin: string | null;
  /** BOTYARD_PUBLIC_URL, the address the server expects to be opened at. */
  publicUrl: string;
}

export interface Health {
  ok: boolean;
  version: string;
  ready?: boolean;
  reason?: string;
  /** Only admins are told how the server is built. */
  storage?: { documents: string; objects: string };
  modules?: string[];
}

export interface StorageDriverView {
  driver: string;
  label: string;
  cloud: "local" | "aws" | "gcp" | "azure";
  kind: "documents" | "objects";
  active: boolean;
  /** Environment variables the driver reads. Secret values are never returned. */
  env: { name: string; required: boolean; description: string; secret?: boolean; set: boolean }[];
}

export interface SettingsView {
  version: string;
  publicUrl: string;
  auth: { tokenRequired: boolean };
  storage: { documents: string; objects: string; drivers: StorageDriverView[] };
}

/** `todo`: nothing is broken, but a team would want it done. */
export type SetupCheckStatus = "ok" | "todo" | "warning" | "error";

/** One thing a workspace needs to be ready for a team. Never contains a secret value. */
export interface SetupCheck {
  id: "settings" | "address" | "encryption" | "documents" | "objects" | "disk" | "computers" | "sso" | "models" | "people";
  title: string;
  status: SetupCheckStatus;
  message: string;
  /** What to do about it, as plain sentences. */
  fix?: string;
}

export interface SetupReport {
  checks: SetupCheck[];
}

/** Non-secret server feature flags readable by any signed-in user. */
export interface WorkspaceFeatures {
  /** Whether periodic chat reviews automatically rewrite bot instructions (`BOTYARD_REVIEW_REWRITE_INSTRUCTIONS=1`). */
  autoRewriteInstructions: boolean;
  /** Whether structured memory routes and tools are enabled on this server. */
  memory: boolean;
}

export interface StorageTestResult {
  documents: { ok: boolean; message: string; latencyMs: number };
  objects: { ok: boolean; message: string; latencyMs: number };
}

export const ProviderInput = Provider.pick({ name: true, kind: true, baseUrl: true, headers: true, openrouter: true })
  .partial({ headers: true })
  .extend({ apiKey: z.string().min(1).optional() });
export type ProviderInput = z.infer<typeof ProviderInput>;
/** `apiKey: null` removes the stored key. */
export const ProviderPatch = ProviderInput.partial().extend({
  apiKey: z.string().min(1).nullable().optional(),
  /** Replaces the stored preferences as a whole; `null` removes them. */
  openrouter: OpenRouterRouting.nullable().optional(),
});
export type ProviderPatch = z.infer<typeof ProviderPatch>;

/** A model as its provider's list describes it. Only what the provider states; anything it leaves out is absent. */
export interface ProviderModel {
  id: string;
  name?: string;
  /** The model's context window in tokens. */
  contextLength?: number;
  /** Suggested `ModelProfile.workingTokens` for it (see `recommendedWorkingTokens`). Present with `contextLength`. */
  workingTokens?: number;
  maxOutputTokens?: number;
  supports?: { tools?: boolean; images?: boolean; reasoning?: boolean };
  /** Its standard price in USD per million tokens. */
  price?: TokenPrice;
  /** When the provider stops serving it (epoch ms). */
  retiresAt?: number;
}

export interface ProviderTestResult {
  ok: boolean;
  code:
    | "ok" | "key_not_checked" | "key_limited" | "no_key" | "key_rejected" | "no_credit" | "rate_limited"
    | "timeout" | "unreachable" | "bad_response" | "provider_error";
  message: string;
  latencyMs?: number;
  /** OpenRouter only: the key's own spending limit and use, in USD. */
  key?: ProviderKeyStatus;
}

export interface ProviderKeyStatus {
  usedUsd?: number;
  /** Absent: the key has no limit of its own. */
  limitUsd?: number;
  remainingUsd?: number;
  /** How often the limit starts over, e.g. "monthly". Absent: never. */
  limitReset?: string;
  expiresAt?: number;
}

export const OpenRouterConnectInput = z.object({
  /** The origin of the page asking, e.g. `https://botyard.example.com`. Must be one the server accepts. Absent: the person copies a code. */
  origin: z.string().max(300).optional(),
  /** Give this provider the new key. Absent: a new provider is added. */
  providerId: z.string().min(1).optional(),
});
export type OpenRouterConnectInput = z.infer<typeof OpenRouterConnectInput>;

export interface OpenRouterConnectStart {
  /** Where to send the person. */
  url: string;
  /** Names this attempt; sent back when finishing. */
  state: string;
  /**
   * `redirect`: OpenRouter returns to `<origin>/models/providers?state=…&code=…` (on denial, without a code).
   * `code`: OpenRouter shows a code to copy, because it only returns to https addresses and to localhost.
   */
  mode: "redirect" | "code";
  expiresAt: number;
}

export const OpenRouterConnectFinish = z.object({ state: z.string().min(1).max(200), code: z.string().trim().min(1).max(1000) });
export type OpenRouterConnectFinish = z.infer<typeof OpenRouterConnectFinish>;

/**
 * `instructions` is accepted from the bot's manager (its creator or an admin).
 * A bot created without instructions starts in setup (`setup.state: "pending"`).
 */
export const BotInput = Bot.omit({ id: true, createdAt: true, updatedAt: true, setup: true, archived: true }).partial({
  role: true,
  instructions: true,
  color: true,
  glyph: true,
  computer: true,
  canMessage: true,
  requireApprovalFor: true,
});
export type BotInput = z.input<typeof BotInput>;
/** `archivedAt`: restore only that archive (an Undo must not undo a later archive). */
export const BotRestore = z.object({ archivedAt: z.number().optional() });
export type BotRestore = z.input<typeof BotRestore>;
/**
 * `null` on a model field clears it (the bot then falls back to its policy, or to the workspace default).
 * `connect` / `disconnect` add bots to `connectedBots` or remove them, applied to the stored list, so two
 * people editing at once cannot undo each other's change (a stale full `connectedBots` could reconnect a
 * bot someone just disconnected). Disconnecting wins when an id is in both.
 * `purpose` updates `setup.purpose` (the 1-2 sentence public summary shown to everyone who uses the bot).
 */
export const BotPatch = BotInput.partial().extend({
  routing: BotInput.shape.routing.nullable().optional(),
  modelPolicyId: z.string().nullable().optional(),
  pinnedTier: BotInput.shape.pinnedTier.nullable().optional(),
  purpose: z.string().trim().max(400).optional(),
  /** Optional CAS guard checked against `bot.setup?.revision ?? 0` (returns 412 `precondition_failed` on mismatch). */
  ifSetupRevision: z.number().int().nonnegative().optional(),
  voice: BotInput.shape.voice.nullable().optional(),
  connect: z.array(z.string()).optional(),
  disconnect: z.array(z.string()).optional(),
});
export type BotPatch = z.input<typeof BotPatch>;

/** The most bots one conversation can hold. */
export const MAX_CONVERSATION_BOTS = 20;

export const ConversationInput = z.object({
  kind: z.enum(["direct", "group"]),
  botIds: z.array(z.string().max(100)).min(1).max(MAX_CONVERSATION_BOTS),
  title: z.string().max(120).optional(),
  maxBotTurns: z.number().int().min(1).max(12).optional(),
  /** Other people to add to a group chat (user ids). */
  memberIds: z.array(z.string()).max(50).optional(),
  /** Other people to add by email address, for callers who cannot list users. Unknown addresses are rejected by name. */
  memberEmails: z.array(z.string().email()).max(50).optional(),
});
export type ConversationInput = z.infer<typeof ConversationInput>;
/** Only the fields present in the request change. (Built by hand: `.partial()` on the stored schema would keep its defaults and wipe absent fields.) */
export const ConversationPatch = z.object({
  title: z.string().max(120).optional(),
  botIds: z.array(z.string().max(100)).min(1).max(MAX_CONVERSATION_BOTS).optional(),
  maxBotTurns: z.number().int().min(1).max(12).optional(),
  /** Replace the member list: these people (and the addresses below) become everyone besides the owner. */
  memberIds: z.array(z.string()).max(50).optional(),
  memberEmails: z.array(z.string().email()).max(50).optional(),
  /**
   * Add people to the member list as it is when the change is saved, so a concurrent leave or addition
   * is kept. Cannot be combined with `memberIds`/`memberEmails`.
   */
  addMemberIds: z.array(z.string()).max(50).optional(),
  addMemberEmails: z.array(z.string().email()).max(50).optional(),
});
export type ConversationPatch = z.infer<typeof ConversationPatch>;

/**
 * Body of POST /api/chat. `id` is the conversation id. Only the newest user
 * message is sent; the server loads the history itself.
 * In a group chat, bots named in `mentions` answer first; with no mentions the
 * server picks who should answer.
 */
export const ChatRequest = z.object({
  id: z.string(),
  message: z.object({
    id: z.string(),
    role: z.literal("user"),
    parts: z.array(z.record(z.string(), z.unknown())),
  }),
  mentions: z.array(z.string()).optional(),
  /** Use the bot's computer for this turn (default true when the bot has one). */
  useComputer: z.boolean().optional(),
});
export type ChatRequest = z.infer<typeof ChatRequest>;

export const ApprovalInput = z.object({
  toolCallId: z.string(),
  /** Ties the decision to the approval request shown on screen, so it cannot be applied to a different call. */
  approvalId: z.string().optional(),
  /** Optional truncated HMAC pin displayed on screen; verified with timingSafeEqual when supplied. */
  approvalHash: z.string().min(1).max(64).optional(),
  approved: z.boolean(),
  reason: z.string().optional(),
});
export type ApprovalInput = z.infer<typeof ApprovalInput>;

export const BrowserControlInput = z.object({
  action: z.enum(["take", "return", "heartbeat"]),
  /** Optional handback note passed to the bot (<= 500 chars). */
  note: z.string().max(500).optional(),
  /** Whether the bot should automatically continue after handback. */
  continue: z.boolean().optional(),
  /** Human takeover streams are controller-only (private) by default. */
  private: z.boolean().optional(),
  /** Authoritative browser-reported origin bound to takeover consent. */
  expectedOrigin: z.string().max(500).optional(),
  /** Authoritative browser-reported targetId bound to takeover consent. */
  expectedTargetId: z.string().max(256).optional(),
  /** Explicit bot id in group chats when multiple bots have computers. */
  botId: z.string().max(100).optional(),
});
export type BrowserControlInput = z.infer<typeof BrowserControlInput>;

export const BrowserInputEventSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("move"), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({ t: z.literal("down"), b: z.union([z.literal(0), z.literal(1), z.literal(2)]), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({ t: z.literal("up"), b: z.union([z.literal(0), z.literal(1), z.literal(2)]), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({ t: z.literal("wheel"), dx: z.number().finite(), dy: z.number().finite(), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({ t: z.literal("key"), code: z.string().min(1).max(64), key: z.string().max(64), down: z.boolean(), mods: z.number().int().min(0).max(15).optional() }),
  z.object({ t: z.literal("text"), s: z.string().min(1).max(2000) }),
  z.object({ t: z.literal("nav"), action: z.enum(["back", "forward", "reload"]) }),
]);

export const BrowserInputRequest = z.object({
  epoch: z.number().int().nonnegative(),
  events: z.array(BrowserInputEventSchema).min(1).max(200),
  botId: z.string().max(100).optional(),
});
export type BrowserInputRequest = z.infer<typeof BrowserInputRequest>;

export const ApprovalCancelInput = z.object({
  reason: z.string().max(300).optional(),
});
export type ApprovalCancelInput = z.infer<typeof ApprovalCancelInput>;

/**
 * Inline webhook config accepted when creating/updating a routine with a webhook trigger
 * without naming an existing endpointId (Grok-Bot-style one-step webhook trigger).
 */
export const RoutineWebhookConfig = z.object({
  signature: WebhookSignature.partial().optional(),
  idempotency: WebhookIdempotency.partial().optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  secret: z.string().min(8).optional(),
});
export type RoutineWebhookConfig = z.input<typeof RoutineWebhookConfig>;

export const RoutineTriggerInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("schedule"), cron: z.string().min(1), timezone: z.string().default("UTC") }),
  z.object({
    type: z.literal("webhook"),
    /** Omit to auto-provision and bind a dedicated webhook endpoint in one step. */
    endpointId: z.string().min(1).optional(),
    /** Optional signing/idempotency config used when auto-provisioning a new endpoint. */
    webhook: RoutineWebhookConfig.optional(),
  }),
  z.object({ type: z.literal("manual") }),
]);
export type RoutineTriggerInput = z.input<typeof RoutineTriggerInput>;

export const RoutineInput = Routine.pick({
  name: true,
  botId: true,
  prompt: true,
  enabled: true,
  approvalMode: true,
  approvalTtlSeconds: true,
  approvalTimeoutAction: true,
  approvalProfile: true,
  overlapPolicy: true,
})
  .partial({ enabled: true })
  .extend({ trigger: RoutineTriggerInput });
export type RoutineInput = z.input<typeof RoutineInput>;
export const RoutinePatch = RoutineInput.partial();
export type RoutinePatch = z.input<typeof RoutinePatch>;

/** Returned by POST /api/routines and PATCH /api/routines/:id when a webhook endpoint was provisioned inline. */
export type RoutineWithWebhook = Routine & {
  webhook?: PublicWebhookEndpoint & { secret?: string; secretShown?: boolean };
};

/** One-click model onboarding: creates missing profiles for a provider and populates a policy. */
export const QuickSetupInput = z.object({
  providerId: z.string().min(1),
  /** Optional custom model ids; omitted slots use the provider kind's recommended preset. */
  fastModel: z.string().min(1).optional(),
  standardModel: z.string().min(1).optional(),
  complexModel: z.string().min(1).optional(),
  /** Target policy to update; omit to update the workspace default (or create "Standard"). */
  policyId: z.string().min(1).optional(),
});
export type QuickSetupInput = z.input<typeof QuickSetupInput>;

export interface QuickSetupResult {
  profiles: ModelProfile[];
  policy: ModelPolicy;
}

export const WebhookInput = WebhookEndpoint.pick({
  name: true,
  signature: true,
  idempotency: true,
  target: true,
  enabled: true,
  maxAttempts: true,
  postToChat: true,
  approvalMode: true,
  approvalTtlSeconds: true,
  approvalTimeoutAction: true,
  approvalProfile: true,
})
  .partial({ signature: true, idempotency: true, enabled: true, maxAttempts: true })
  .extend({
    /** Provide your own signing secret (e.g. the one the sender shows you). Omit to have one generated. */
    secret: z.string().min(8).optional(),
  });
export type WebhookInput = z.input<typeof WebhookInput>;
export const WebhookPatch = WebhookInput.partial();
export type WebhookPatch = z.input<typeof WebhookPatch>;

export const PushSubscriptionInput = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({
    p256dh: z.string().min(1).max(300),
    auth: z.string().min(1).max(300),
  }),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>;

export const NotificationChannelInput = z.object({
  name: z.string().trim().min(1).max(80),
  kind: NotificationChannelKind,
  enabled: z.boolean().optional(),
  graceDelaySeconds: z.number().int().min(0).max(300).optional(),
  webhookFormat: NotificationWebhookFormat.optional(),
  url: z.string().url().max(2000).optional(),
  secret: z.string().min(1).max(500).optional(),
  pushSubscription: PushSubscriptionInput.optional(),
});
export type NotificationChannelInput = z.input<typeof NotificationChannelInput>;

export const NotificationChannelPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  graceDelaySeconds: z.number().int().min(0).max(300).optional(),
  webhookFormat: NotificationWebhookFormat.optional(),
  url: z.string().url().max(2000).optional(),
  secret: z.string().min(1).max(500).nullable().optional(),
  pushSubscription: PushSubscriptionInput.optional(),
});
export type NotificationChannelPatch = z.input<typeof NotificationChannelPatch>;

/**
 * Response of POST /hooks/:endpointId.
 * - 202 `{ status: "accepted" }` the first time a key is seen: stored and queued.
 * - 200 `{ status: "duplicate" }` for a repeat of a key: nothing is queued again;
 *   `delivery` reports where the original stands. The header `Idempotent-Replayed: true` is set.
 * - 401 bad or missing signature, 404 unknown or disabled endpoint, 413 body over 1 MiB.
 */
export interface WebhookAck {
  status: "accepted" | "duplicate";
  deliveryId: string;
  idempotencyKey: string;
  delivery: { status: string; attempts: number; receivedAt: number; processedAt?: number };
}

export type MarketplaceItemSummary = Pick<
  z.infer<typeof MarketplaceItem>,
  "id" | "type" | "name" | "publisher" | "description" | "version" | "categories" | "icon" | "source"
> & { installedOn: "all" | string[] | null };

export const InstallInput = z.object({
  botIds: z.union([z.literal("all"), z.array(z.string())]),
  /** Secret name -> value. Omitted names keep their stored value. */
  secrets: z.record(z.string(), z.string()).optional(),
});
export type InstallInput = z.infer<typeof InstallInput>;

/** Outcome of fetching one remote registry. */
export interface RegistryReport {
  url: string;
  source: string;
  ok: boolean;
  /** Items accepted from this registry. */
  items: number;
  /** Items skipped because they failed validation. */
  invalid: number;
  /** Items skipped because a built-in item has the same id. */
  shadowed: number;
  error?: string;
  problems: string[];
}

export const LibraryPatch = z.object({
  name: LibraryFile.shape.name.optional(),
  pinned: z.boolean().optional(),
});
export type LibraryPatch = z.infer<typeof LibraryPatch>;

export const LibrarySend = z.object({
  destination: z.string().min(1),
  /** One of the destination's `folders`, or (when it allows `subfolders`) a path below one. Omit for its root. */
  folder: z.string().max(500).optional(),
  /** File name at the destination. Default: the Library file's name. */
  name: LibraryFile.shape.name.optional(),
});
export type LibrarySend = z.infer<typeof LibrarySend>;

export interface LibraryLink {
  /** Absolute URL. */
  url: string;
  expiresAt: number;
}

export interface LibraryUsage {
  bytes: number;
  files: number;
  quotaBytes: number;
  /** Largest single file accepted, in bytes. */
  maxFileBytes: number;
  /** Days an unpinned file is kept. */
  retentionDays: number;
}

/** `MemoryEntry.tags` without its `[]` default: in a request, tags that were not sent must stay absent, not become "no tags". */
const MemoryTagsInput = MemoryEntry.shape.tags.unwrap().optional();

export const MemoryEntryInput = z.object({
  title: MemoryEntry.shape.title,
  content: MemoryEntry.shape.content,
  tags: MemoryTagsInput,
  pinned: z.boolean().optional(),
});
export type MemoryEntryInput = z.input<typeof MemoryEntryInput>;

export const MemoryEntryPatch = z.object({
  title: MemoryEntry.shape.title.optional(),
  content: MemoryEntry.shape.content.optional(),
  tags: MemoryTagsInput,
  pinned: z.boolean().optional(),
  /** Optimistic concurrency guard: if the stored entry's revision differs, returns 412 `precondition_failed`. */
  ifRevision: z.number().int().min(1).optional(),
});
export type MemoryEntryPatch = z.input<typeof MemoryEntryPatch>;

export interface MemoryListResponse {
  items: MemoryEntry[];
  usage: MemoryUsage;
  canEdit: boolean;
}

/** Who added a tool server from a chat (items with `source: "workspace:chat"`). */
export interface CustomItemDetail {
  createdBy?: string;
  /** The bot that added it. */
  botId: string;
  createdAt: number;
  /** The viewer may remove it now: they added it (or are an admin) and nothing has it installed. */
  removable: boolean;
}
export type MarketplaceItemDetail = z.infer<typeof MarketplaceItem> & { install?: PublicInstall; custom?: CustomItemDetail };

