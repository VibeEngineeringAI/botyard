# Security review findings

Independent security reviews of the build, requested 2026-11-25. Each reviewer had one area and reported with proof against a local test server. The focused reviews were read-only; fixes are tracked in the Status column.

## Decisions made by the user after the reviews

- **Routines and webhooks are owner-scoped.** Only the creator and admins can see or change them; their run conversations belong to the creator; admins see metadata only.
- **Bots stay shared, with protected changes.** Everyone can chat with a bot and use its computer. Changing or deleting a bot, and force-stopping its computer, need its creator or an admin. The UI will label a bot's computer as shared.
- **Unsigned webhook endpoints are admin-only**, off by default.
- **Fix work**: three more Opus 5.5 agents fix in parallel (server hardening, privacy and ownership, clients), plus the last Astra 6.2 slot for complexity tuning. GLM 5.3 and DeepSeek 1017 re-check afterwards.

Chosen without asking: bot computers will refuse connections to loopback, link-local and private addresses by default, with an admin allow-list; the VM process will start without the server's secrets; sign-in lockout will count per email and address pair, so one client cannot lock out another.

Reviewers: Opus 5.5 (roles and model secrecy, may fix), GLM 5.3 (three areas), DeepSeek 1017 (three areas). An Astra 6.2 security review was refused by its provider's safety filter and did not run.

## Webhooks, stored secrets, outbound requests (GLM 5.3)

| Severity | Finding | Status |
|---|---|---|
| Medium | The public webhook URL has no rate limit. 25 rapid unsigned requests were all accepted, each storing a delivery and up to 1 MiB of body for 30 days, so anyone with a URL can fill the store. | Fixed, confirmed by re-check |
| Medium | Idempotency keys are chosen by the caller and shared across senders. The same key with a different body was answered as a duplicate of the first sender's delivery and never processed. On an endpoint with no signature, someone who knows only the URL can pre-empt or suppress real events. | Fixed, confirmed by re-check |
| Medium | Without `BOTYARD_SECRET_KEY` the server starts anyway and encrypts provider keys, webhook secrets and install secrets under a key that is in the repository. | Fixed, confirmed by re-check |
| Low | Request headers such as `x-api-key` are stored verbatim on a delivery, and deliveries are visible to every regular user. Only `authorization`, `cookie` and signature headers are redacted. | Fixed, confirmed by re-check |
| Low | Listing a provider's models reads the response with no size cap. | Fixed, confirmed by re-check |

Design point: a webhook's body is placed verbatim in the bot's prompt, and the bot runs with its tools. A sender with the URL and secret can make the bot run any command its tools allow on its own computer and message other bots. On an endpoint with no signature, knowing the URL is enough, and regular users can create such endpoints.

Checked and sound: signatures are computed over the raw bytes with constant-time comparison, nothing is stored before verification, the 1 MiB cap holds for streamed bodies, secrets are never returned by any route, provider keys are never echoed, registries and single sign-on discovery refuse redirects and cap sizes, and host-side MCP servers cannot start unless explicitly enabled. Caution on that last one: if it is enabled, a regular user installing a malicious registry item would get code execution on the host.

## Computers and command execution (DeepSeek 1017)

Tested with real VMs.

| Severity | Finding | Status |
|---|---|---|
| High | A bot's computer has unfiltered outbound network access to everything the host can reach. From inside a VM the reviewer fetched a service on the host's LAN address and the Botyard server itself, and the host attempted the cloud metadata address. Services bound to the host's `127.0.0.1` were not reachable. Any command a bot runs inherits this, including one planted by prompt injection. | Fixed, confirmed by re-check |
| High (design) | A bot's computer is shared, and any regular user can take it over or destroy it. While one person's turn held the computer, a second person ran commands on it, force-stopped it, snapshotted it, and deleted the bot along with its disk and snapshot. | Fixed, confirmed by re-check |
| Medium | The "run a command" route lets the caller choose the lease length. A lease of 24.9 days was accepted, which blocks stopping that computer and can hold all capacity. | Fixed, confirmed by re-check |
| Medium | The computers list shows who holds each lease as `chat:<conversation id>`, exposing other people's conversation ids to every user. The conversations themselves stay unreadable. | Fixed, confirmed by re-check |
| Medium | The process that hosts a VM inherits every server secret in its environment (secret key, admin password, and in production the API token and cloud credentials). The guest cannot read them today, but any escape bug would become a full compromise. | Fixed, confirmed by re-check |
| Low | A regular user can create bots with up to 4 GiB of memory each, and unlimited bots leave a 64 MiB disk image each on the host. | Fixed, confirmed by re-check |
| Low | Snapshots are checked by size only, with no checksum, and are copied from a running guest, so a forced stop can capture an inconsistent filesystem. | Fixed, confirmed by re-check |

Checked and sound: every command the server builds on the host side (disk creation, paths, object keys) uses argument arrays and server-generated ids, with no shell, path traversal or option injection. The shutdown policy route is admin-only. A snapshot from one bot cannot be restored into another.

Not verified: a real cloud metadata service, an escape from the VM, tampering with a stored snapshot.

## Model secrecy for regular users (GLM 5.3)

The reviewer set up recognisable provider, model and policy names, then requested about 60 routes and every stream as a regular user and searched the raw bytes.

| Severity | Finding | Status |
|---|---|---|
| High | Compaction checkpoints tell regular users which model wrote the summary. The checkpoint list, "summarise now" and rebuild routes all return the provider id, model slug, profile id and token counts. | Fixed, confirmed by re-check |
| Low | When a bot hits its daily spend limit, the message a regular user gets states the exact dollar value of the limit and mentions "its routing". | Fixed, confirmed by re-check |

Checked and sound: all 22 admin-only route patterns answer 403 with no differences in the body; chat streams for normal, tool-using and group turns contain no model, provider, tier, token, cost or fallback fields, verified chunk by chunk while the server log confirmed a fallback had happened; stored messages reach regular users with empty metadata; bots and conversations are reduced correctly; sending real and fake policy ids gives the same 403, so there is no way to probe which exist; the event stream delivered model and routing events to the admin and not to the regular user; routine runs, webhook deliveries, marketplace listings, computer events, titles and previews carry no routing data; the system prompt names no model, provider or policy.

Inherent and not fixable by shaping: with real providers, a fallback or a tier change can still be guessed from how long an answer takes.

## Conversation privacy and route protection (DeepSeek 1017)

| Severity | Finding | Status |
|---|---|---|
| High (design) | Every regular user can read every unattended run. Conversations with no owner are readable by anyone signed in, and routine, webhook and bot-to-bot runs are created with no owner. A second user read another person's routine prompt and the webhook payload that triggered it, and received its live events. | Fixed, confirmed by re-check |
| High (design) | Routines and webhooks are workspace-wide, not per person. A second user read another person's routine prompt and run results, renamed the routine, and read webhook deliveries including the request body preview. | Fixed, confirmed by re-check |
| High (design) | A bot's computer carries one person's files to another. One user wrote a file through "run a command"; another read it. | By design after the user's decision: computers stay shared and are now labelled as shared in the UI |
| Medium | Checkpoints return the summarising model to regular users (also found by the model secrecy review). | Fixed, confirmed by re-check |
| Medium | Renaming a group chat silently removes its other members. The update schema fills in an empty member list when the request does not mention members. | Fixed, confirmed by re-check |
| Low | Lease holders and computer events are visible to everyone. | Fixed, confirmed by re-check |

Checked and sound: on a person's own direct chat, another user, a non-participant admin and an anonymous caller got 404, 404 and 401 on every conversation, message, checkpoint, pin, approval and chat route, including guessed and neighbouring ids; the admin checkpoint route strips the summary; routing decisions and signals contain no text or titles; removing someone from a group stopped their reads and events immediately; the route rules cover every registered route, and encoded, doubled-slash, case and HEAD variants do not bypass them; ids from one conversation or endpoint used against another answer 404.

Not confirmed: a 5-second window where a removed group member could still get events if one notification is lost; conversations with no owner can be deleted by anyone; a deleted owner leaves a group unmanageable; regular users can overwrite each other's marketplace install secrets.

## Roles and model secrecy, end to end (Opus 5.5)

Run against a live server with two admins and two regular users. Server suite after its fix: 355 tests pass.

| Severity | Finding | Status |
|---|---|---|
| High | Bot-to-bot chats had no owner. When one person's bot messaged another bot, that person's text went into a single chat per bot pair that every signed-in user could list, read and receive events for, and later turns carried it into the model's context while answering other people. | **Fixed**, with a regression test. A bot-to-bot chat started from someone's conversation now belongs to that conversation's people. |
| Medium | Regular users can tell when the configured models failed: the built-in demo model is always the last resort and its reply says the workspace is in demo mode. | Fixed, confirmed by re-check |
| Medium | Any anonymous caller can lock any account out of sign-in for 15 minutes with ten wrong passwords, and can repeat it. | Fixed, confirmed by re-check |
| Low | Password hashing uses scrypt with N = 2^15; current OWASP guidance is at least 2^17. | Fixed, confirmed by re-check |
| Low | Each routing decision event is published twice. | Fixed, confirmed by re-check |
| Low | The computers list shows lease holders to everyone. | Fixed, confirmed by re-check |

Checked and sound: all 90 registered routes are classified as intended, and the only public route outside `/api` is webhook ingest; trailing or doubled slashes, encoded characters, `..`, upper case, HEAD and method-override headers do not get past the admin checks; regular users get 403 on every admin route and no model, provider or policy names on any route they can reach; the chat stream carries only the bot id and time as metadata, including when a provider fails; sessions end on password change, role change, disable, delete and logout; cookie requests with a missing, foreign or null origin are refused; the last-admin guards hold.

Design risks it raised:

- Regular users can rewrite any bot's instructions or delete admin-configured bots. With the instructions, a user can make a bot copy other people's messages to its computer or send them elsewhere.
- Single sign-on admin claims only promote; losing the claim never demotes.
- The one-time code used for app sign-in is not bound to the device, so another app that registers the `botyard://` scheme could use it within 60 seconds.
- A page served from `http://localhost` on port 80 is accepted by default for sign-in requests.
- A bot-to-bot chat started from a group copies the group's people at creation, so someone removed from the group later can still read it.

## Sign-in and sessions (GLM 5.3)

No critical or high findings. Four low.

| Severity | Finding | Status |
|---|---|---|
| Low | Sign-in lockout: anyone who knows an email can block that person's login for repeated 15-minute windows, because the counter goes up before the password is checked. | Fixed, confirmed by re-check |
| Low | The one-time code used for app sign-in is bound only to the user, not the device. A `botyard://auth?code=...` link sent to someone within its 60-second life would sign their app into the sender's account. | Fixed, confirmed by re-check |
| Low | Single sign-on promotes to admin but never demotes when the claim or email list no longer names the person. | Fixed, confirmed by re-check |
| Low | Starting a single sign-on flow needs no session and is not throttled; each call writes a short-lived record to the store, so it can be flooded. | Fixed, confirmed by re-check |

Checked and sound: salted scrypt with bounds-checked parameters and a dummy check for unknown emails, giving identical responses and timing; 256-bit session tokens stored only as a hash, with sliding and absolute expiry; logout, password change, admin reset, disable, delete and role change all end sessions, and an open event stream closes at once; cookies are HttpOnly and SameSite=Lax, with Secure and the `__Host-` prefix on https; requests from a foreign, look-alike, null or missing origin are refused; throttling shares one counter across case variants of an email, and a spoofed `X-Forwarded-For` is ignored; the setup code has about 99 bits, is hashed at rest, and two racing setups create exactly one admin; role, disabled and email cannot be set through an update body; the single sign-on flow has single-use browser-bound state, nonce, PKCE, a redirect allow-list, asymmetric-only ID tokens, and links by email only when the provider vouches for it.

## Web, desktop and mobile clients (DeepSeek 1017)

| Severity | Finding | Status |
|---|---|---|
| Medium | A crafted sign-in link silently switches a person to someone else's account. The page that finishes single sign-on trades any `?code=` on load, with no confirmation, even when someone is already signed in; the desktop and mobile apps accept any `botyard://auth?code=...` link, which any web page can open. Whatever the person then types goes into the other account. | Fixed, confirmed by re-check |
| Low | Android backups carry the session token. Backups are allowed with no exclusions, and the token lives in the WebView's local storage. | Fixed, confirmed by re-check |
| Low | Any user can make every viewer's browser fetch an arbitrary address by posting a message whose image attachment points at it. It reveals the viewer's address and browser, and can probe a local network. The desktop app blocks it; the web and mobile builds do not. | Fixed, confirmed by re-check |
| Low | No content security policy outside the desktop app. | Fixed, confirmed by re-check |

Checked and sound: markdown and readmes are sanitised (no script, frame or style, script links dropped, links without referrer); tool output and all other data render as text; there is no raw HTML injection point; the session token is kept only in local storage for non-cookie origins and never in a URL or log; credentials go only to the configured server and not to public webhook URLs; a regular user's client requests no admin data, and signing in as someone else drops the cached data; the desktop app runs sandboxed with context isolation, a traversal-safe file handler, navigation and permissions denied, and strict deep-link parsing; the mobile app has cleartext off by default and release debugging off.

Unfinished rather than defects: a failed single sign-on shows a blank page because the error code is never displayed; the opt-in for plain-http servers looks ineffective on Android; the server address field accepts `//host`, which would send the token elsewhere if someone typed it.

## Routing and compaction correctness (Astra 6.2)

Not a security review, but it fixed defects that affect what bots are sent. Server suite afterwards: 359 tests pass.

| Area | What went wrong | Status |
|---|---|---|
| Chat store | A message update could erase a pin set at the same moment. A slower server process could append a message behind a checkpoint's cut, hiding an unsummarised turn from the bot. | Fixed |
| Compaction | Two bots reusing a tool-call id could hide a pending call behind a cut. Small context windows left no room for the summary's input. Long rebuilds hit the 16-call limit. | Fixed |
| Prompt assembly | Pinned tool output was shortened. Oversized pastes reached the provider. The budget ignored tool definitions and the space needed for the answer. | Fixed; an oversized request now gets a clear 413 and its text is kept |
| Router | Stale profiles and models that cannot use tools or images were still called. An empty answer prevented fallback. Interrupted streams and judge timeouts were recorded wrongly. | Fixed |
| Complexity | Checkpoints hid recent failures from the score, computer timeouts were not counted, delayed writes reverted history. | Fixed |
| Routing log | One escalated answer was counted twice, decision events were duplicated, and short provider text could enter attempt records. | Fixed |

Live check: 20 turns on the demo model produced 40 messages and 24 automatic checkpoints. Every earlier message stayed byte-identical, every checkpoint linked correctly, and a rebuild from the originals preserved coverage.

### Complexity scoring is weak without the judge

- "Prove the Riemann hypothesis." scored **simple** (0.15).
- "First count, then stop." scored standard (0.55); the same sentence in Chinese scored simple (0.15). The multi-step signal is English-only.
- Adding a triple backtick to a trivial request bought the **complex** tier (0.85), so the expensive tier can be forced cheaply.
- In a group chat the step-down state is shared by all bots, so a second bot answering "hello" inherited the complex tier.
- The token estimator predicted 100 tokens for a sample that was really 600 under one common tokeniser.

Not verified with a real model: how faithful summaries are, whether the judge can be talked into a low score by the text it rates, and token headroom across providers.

## Fix round (2026-11-26, early hours)

Four agents fixed the findings, each fix with a test that failed on the old code. Afterwards the whole workspace typechecks and 1,049 offline tests pass (server 540, web 348, desktop 26, mobile 13, core 44, queue 10, storage 68).

What changed:

- **Bot computers**: outbound connections to loopback, link-local (cloud metadata), private ranges and the server's own addresses are refused by default, checked on the resolved address; an admin can allow specific hosts. A real VM could reach a public site but not the host's LAN listener, the Botyard server or the metadata address. The VM process starts with no server secrets. Leases and command timeouts are capped. Snapshots carry a SHA-256 that is verified on restore.
- **Webhooks**: rate limits per endpoint and address that hold across server processes; the same idempotency key with a different body answers 409; unsigned endpoints ignore caller keys and are admin-only; credential-like headers are redacted.
- **Sign-in**: lockout counts per email and address pair, so one client cannot lock out another; the app sign-in code needs the verifier from the device that started the flow; single sign-on claims now demote as well as promote; password hashing raised to scrypt N = 2^17 with re-hash on next sign-in; the server refuses to start on persistent storage without a secret key.
- **Ownership**: routines and webhooks belong to their creator; bots can be changed or deleted only by their creator or an admin; marketplace installs can be changed only by the installer or an admin; host-run tool servers reach bots only while an admin's install stands behind them; live events follow the same rules; deleting a user disables their routines and webhooks.
- **Model secrecy**: checkpoints no longer name the summarising model to regular users; the spend-limit message no longer states the amount; when every configured model fails the turn fails with a plain error, with no silent answer from the demo model.
- **Clients**: a sign-in link is ignored unless this device started the flow, and never switches accounts silently; remote images are shown as links; the web and mobile builds carry a content security policy; Android backups exclude the session token.

A regular user viewing a bot they did not create (read-only):

![member-bot-read-only.png](attachment:57418520-19c5-44b9-ab9e-107e7ce57e72)

The Computers page as a regular user: the shared-computer note, "In use" in place of the lease holder, no force stop:

![computers-member.png](attachment:8488f848-609a-46d1-9cc0-b2a96930dd10)

The webhook editor as a regular user: no unsigned option:

![webhook-signature-member.png](attachment:b9984246-af25-490e-81d4-94ad615ead20)

A remote image attachment shown as a link, not loaded:

![remote-image-as-link.png](attachment:95746831-0b36-4099-b0a6-eb02998ec895)

Limits that remain:

- A snapshot taken while a computer is running is crash-consistent, not clean: a file being written at that moment may be partial.
- With real providers, a fallback or tier change can still be guessed from how long an answer takes.
- A bot's computer is shared by everyone who uses the bot; files on it are visible to them. This is now stated in the UI.
- The Android and iOS projects were not compiled, so their backup and network settings are checked as text only.
- No real cloud account, model provider or identity provider has been used.

## Re-check of the fixes

Two GLM 5.3 and two DeepSeek 1017 reviewers reproduced the original findings against the fixed code and looked for weaknesses the fixes introduced. Every original finding in their areas was confirmed fixed. They found the following, all now fixed with tests:

| Severity | Found by the re-check | Fix |
|---|---|---|
| High | Credential borrowing through a bundle. One user installed a tool server with their own access token; a second user installed a bundle containing that item, which extended the first user's install, token included, to the second user's bot, and the first user could not revoke it. | A bundle is refused when it includes an item someone else installed, unless the caller is that person or an admin. |
| Low | An allow-list entry of `0.0.0.0/0` silently switched the network filter for bot computers off. | Ranges broader than /8 (IPv4) or /32 (IPv6) refuse startup. |
| Low | Webhook rate limits were counted before the signature check, so someone with only the URL could use up an endpoint's shared budget and shut out the real sender. | Only the caller's own address is counted before verification; the shared budget is charged after it. |
| Low | Allowing a host name for bot computers trusts its DNS for as long as the computer runs. | Documented, with advice to list addresses or narrow ranges. |
| Low | A sign-in link delivered a second time in the same app session re-applied the finished sign-in without the "switch accounts" question. | The outcome is forgotten once sign-in completes. |
| Low | Any participant of a group chat could change its bots, title and turn limit. | Only the person who started a chat can change its settings. |
| Low | The deployment guidance for the content security policy header would have blocked the page's theme script. | Guidance corrected: the build's meta tag carries the policy; the header adds only what a meta tag cannot. |
| Low | Bot names differing only by case, width or spacing could imitate an existing bot. | Names are compared after normalisation. Look-alike letters are not caught. |
| Low | Adding people to a group by email reveals whether an address has an account, with no limit. | Regular users get 40 lookups an hour (per server process). |

One further defect was caught by the final end-to-end run, not by a reviewer: after the "no silent demo fallback" change, adding a first real provider made every seeded bot stop answering, because their pinned demo model was no longer accepted. A bot's pinned model is now used as written when no policy model applies, and dropped only as a last resort behind a policy.

Incident during the re-check: a GLM reviewer's cleanup killed an unrelated process on the user's machine (`config-ui-server.mjs` in `github-comment-cli`, port 4179) and restarted it without its original environment. The user was told.

## State at the end

- The workspace typechecks and 1,054 offline tests pass (server 544, web 349, desktop 26, mobile 13, core 44, queue 10, storage 68).
- The end-to-end script passes on SQLite with real VMs: 24 steps including the regular-user checks, then a restart with local disks wiped and 10 persistence checks, the computer's disk restored from its checksummed snapshot.
- Decisions left with the user: whether running commands on a bot's computer should also be limited to its creator and admins; and how to reassign things created before ownership existed, which are now admin-only.

## After the reviews: larger computer disks (2026-11-25, not reviewed)

Computer disks went from a fixed 64 MiB to a size per bot (2 GiB by default, at most `BOTYARD_COMPUTER_MAX_DISK_MIB`, 5 GiB unless changed). This reopens part of the low finding above about disk images on the host, and no reviewer has looked at the change:

- A regular user can create bots, and each bot's computer can now fill a disk of up to the ceiling. Disks are sparse files on the server's data volume, next to the SQLite file and the local object store on a default install, and nothing caps their total. Before, 50 computers could hold 3.2 GiB together; now a handful of full disks can fill a 30 GiB volume and stop the server from writing; on a storage class that does not enforce volume sizes (k3s's local-path) they fill the node's own disk. The only guard is that no computer starts while less than `BOTYARD_COMPUTER_MIN_FREE_MIB` (1 GiB) is free; a computer that is already running can still write its disk full. Options not taken: reserving each disk's full size before a computer may start, stopping computers when the volume runs low, or a separate volume for disks.
- Bots are now told that commands can use `sudo` (the VM images always allowed it). Root inside the VM does not widen what the VM can reach: the network rules are enforced in the server process, and the real-VM test that a guest cannot reach the host's network, the server or the metadata address still passes.
- Snapshots are compressed. A restore unpacks an object from the object store before its checksum can be checked; the output is cut off at the recorded image size, and anything that fails to unpack, is the wrong size or has the wrong checksum is refused and removed.
- `e2fsck` and `resize2fs` now run on disk images (on a copy, as the server's user) when a disk is grown. The images are written by guests, so these tools parse data a bot controls.

## Performance and security review (2026-11-27)

Six Opus 5.5 reviews (authorization, outbound requests, computers, request edge, storage costs, client costs). GLM 5.3 and DeepSeek 1017 re-checked the security findings and confirmed them. Opus 5.5 fixed the security findings; Astra 6.2 fixed the cost findings. A separate Opus 5.5 re-review of the fixes found four problems, which were fixed before this was written.

| Severity | Finding | Fix |
|---|---|---|
| High | Members could make the server download any https address through a chat attachment (the AI SDK downloads URL file parts) and read it back through the bot. Thousands of parts per message were downloaded at once, each up to 2 GiB, again on every turn. | Attachments must be inline (`data:`) and readable; stored links reach the model as a note; every model call gets a download function that refuses all URLs. At most 10 files per message. |
| Medium | No request body limit: an anonymous 256 MiB sign-in body was read in full. | 1 MiB limit on `/api`, enforced before sign-in and on chunked bodies. |
| Medium | A member could put their own credentialed install on someone else's bot, or on every bot, and the bot's creator could not remove it (the earlier bundle fix did not cover direct installs). | Members add only bots they manage; "all" is admin-only; anyone takes an install off bots they manage; a member's install reaches only bots they manage at read time, including old records. |
| Medium | Disabling an account left its webhooks, routines and credentialed installs running (only delete stopped them). | Disable runs the same stop hooks; ingest, the webhook worker, routine runs and install credentials check for a disabled creator. |
| Medium | A captured signed webhook (`hmac-sha256`, `github`) could be replayed with a new idempotency header. | A signed body already accepted is a duplicate within the endpoint's duplicate window (one day by default, up to 30), whatever key it carries. |
| Medium | Bot computers could reach Azure's WireServer `168.63.129.16`. | Blocked. |
| Medium | Any member could snapshot any computer repeatedly, each a full disk copy without a free-space check; repeated commands held every computer slot. | Snapshot needs the bot's creator or an admin; full-disk copies and restores reserve their size; commands are capped per person (2) and per computer (4); leases are capped. |
| Medium | A reader that stops reading the event stream grew server memory without limit. | Streams close past 100 pending events; at most 8 streams per session per process. |
| Medium | Anonymous sign-ins could take every libuv thread (4 concurrent scrypt hashes); setup hashed before checking its state; IPv6 callers dodged the throttle by changing address. | 2 hashes at once; setup checks first; IPv6 counted per /64. |
| Medium | Routines could fire every second, with no per-person cap. | One-minute floor, 50 routines per person. |
| Low | An admin's webhook pointed at a member's routine kept the run's answer and error. | Kept only when the endpoint and routine have the same creator. Deliveries stored earlier keep them until they expire. |
| Low | Disk tools (`e2fsck`, `resize2fs`, `mkfs`) had no timeout and outlived a killed boot. | Timeouts; the VM process runs in its own process group. |
| Low | Group chats could not be left, and nobody could clean up a group whose owner was deleted. | `POST /api/conversations/:id/leave`; an admin may delete a group whose owner is gone, without reading it. |
| Low | Registry tool servers could use plain http or private addresses; registry URLs with credentials were logged. | Public https only unless `BOTYARD_MCP_ALLOW`; connections go to the checked address; only scheme, host and path are logged. |
| Low | A group could name any number of bots (200,000 reads per request). | At most 20 (`MAX_CONVERSATION_BOTS`). |

Found by the re-review and fixed: a tool server answering with an HTTP status outside 200–599 crashed the server; a member could turn an old "all" install into a list naming someone else's bot; a failed record save after a stop could make the next boot restore an older snapshot over a newer disk; a fixed signed body was refused for 30 days.

Cost fixes in the same round: an idle process went from about 536,000 to under 205,000 store calls a day (queue polls back off to 30 s and wake on local enqueues; the event bus stops re-reading its lookback window; routine due times are cached; the webhook recovery sweep runs every 5 minutes); usage totals batch concurrent calls (28 store calls per call at concurrency 20 → 1.4); stored messages no longer trigger a visibility read per open stream; a turn reads its history once; computer commands under a lease write nothing, an unchanged disk is not uploaded on stop, a snapshot reads the disk once, and each computer's events have their own partition; Firestore pages are no longer capped at 64, Cosmos queries skip the query plan, S3 listing skips a HEAD per object and snapshots up to 64 GiB fit; the web client throttles routing and usage refetches, does not refetch everything on tab return, and Marketplace Browse no longer loads the markdown renderer; the mobile app no longer ships 7.9 MB of source maps.

Verification (after merging main with the inbox and Alpine Chromium VMs): the workspace typechecks; 1,726 offline tests pass (server 860, web 629); the DynamoDB/MinIO, Cosmos/Azurite and Firestore/fake-GCS emulator suites pass (48, 49, 44); all 152 coordinator tests pass, including every real-VM test; `scripts/smoke-cycle.sh --wipe-disks` passes on SQLite with real VMs.

Limits that remain: the per-person command cap, stream cap and free-space reservations count per server process; an old explicit install list keeps reaching other people's bots only when its record has no installer; with several server processes, queue jobs enqueued by another process can wait up to 30 s.
