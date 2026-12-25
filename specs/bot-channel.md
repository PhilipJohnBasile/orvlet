# Bot channel for WeChat and Feishu (row 1620)

## Goal

Talk to Orvlet from WeChat or Feishu through a bot the user owns: a message from an owner-paired
sender starts a task in a workspace the owner allowed, and the reply returns to the same
conversation. This is the same product shape as `specs/messaging-channels.md` (Telegram, Slack,
Discord, Teams) extended to two more platforms; it reuses that spec's and
`specs/remote-control.md`'s pairing, ownership and approval discipline. It does not create a
parallel auth model.

## Status (2026-10-20)

Built and executed against protocol-faithful local doubles: the runtime-validated protocol
(`packages/shared/src/bot-channel.ts`), the two wire protocols
(`packages/shared/src/bot-channel-wechat.ts`, `packages/shared/src/bot-channel-feishu.ts`), the
WeChat iLink and Feishu clients, the router (commands, bind codes, reply granularity, approvals)
and the platform reply sinks and inbound runners (`packages/services/src/bot-channel/`). The
doubles in `tests/fixtures/bot-channel/` speak the vendors' published client protocols over
loopback HTTP and WebSocket. No real account was created or used. Live behavior with real
accounts is owner-run (see "Owner run steps").

**Design decision (2026-10-20, second slice).** In the app, WeChat and Feishu are
ordinary messaging channels (`specs/messaging-channels.md`, "WeChat and Feishu", "Model and mode
from a chat"): connectors in `packages/desktop/src/main/messagingChannels/` (`wechatConnector.ts`,
`feishuConnector.ts`) built on this spec's clients, Main ownership, the window relay, sealed tokens,
the allowlist with pairing (the WeChat QR scanner is allowed by the login itself), persistence in
`messaging-channels.json`, and the Settings page. The router and bind codes in
`packages/services/src/bot-channel/` stay as the tested protocol layer; the app uses the
messaging channels' allowlist, pairing code and router instead. `/model` and `/mode` exist in
the app only inside the owner's on-Mac allowlist (ask or plan, never Full access).
`messaging-channels.json`, and the Settings page. The router, bind codes and reply granularity in
`packages/services/src/bot-channel/` stay as the tested protocol layer and are not wired into the
app: approvals use the messaging channels' `/approve` text, Feishu answers stream into one patched
card, and WeChat uses the no-edit mode. `/model` and `/mode` exist in the app only inside the
owner's on-Mac allowlist (ask or plan, never Full access).

**Third slice (2026-10-20, row 1620 closeout).** Carried into the app
(`specs/messaging-channels.md`, "WeChat and Feishu"): Feishu group admission on a bot @-mention
(open_id match, `@_all` refused) and topic replies in the thread (`reply_in_thread: true`); the
separate Feishu decision card (Approve once / Deny, Deny only when the approval needs the Mac,
bound to the task, interaction, chat and sender, presses over the long connection, patched to
"Decision recorded"); the collapsed tool-summary panel in the streamed card; and the WeChat
`getupdates` cursor persisted across restarts; and per-channel reply granularity (`stream`,
`progress`, `final`, Settings → Replies); and a per-channel workspace scope (the default project
plus the projects ticked under Projects a chat may choose, `/project` inside it, anything else
refused as `workspace-not-allowed`). Still not wired: a per-binding (per-sender) workspace scope
(every allowed sender of a channel shares its scope), and Feishu bind codes (the app pairs with
the messaging-channels pairing code).

**Closeout slice (2026-10-20, third slice).** Carried into the app as messaging-channel behavior
(`specs/messaging-channels.md`, "WeChat and Feishu", "Project scope from a chat", "Replies"):
Feishu group and topic admission with the bot's own @-mention (open_id match, `@_all` refused,
topic replies with `reply_in_thread: true`); the separate Feishu decision card (Approve once /
Deny, Deny only for approvals that need the Mac, presses over the long connection bound to the
task, the interaction, the card and the sender, patched to "Decision recorded"); the collapsed
`collapsible_panel` tool summary in the streamed Feishu card; per-channel reply granularity
(`final`, `progress`, `stream`); a per-channel workspace scope with `/project` and
`workspace-not-allowed` refusals; and the WeChat `getupdates` cursor persisted across restarts.
The app's equivalent of a Feishu bind code is the messaging-channel pairing code (10 minutes,
five wrong codes end the session, single use).

## Non-goals and hard limits (same bar as messaging channels)

- Off by default, opt-in, local-first. No hosted relay, account or vendor service beyond the
  platform API the user's own bot credentials reach. No hidden network: a disabled channel makes
  no request at all. No telemetry.
- A bot message can never choose settings, permission rules or Full access. It can switch only
  within what the owner allowed on the Mac: the project among the binding's workspaces (each a
  subset of the bot's workspaces), the model among the bot's `allowedModels`, and the run mode
  between `ask` (Ask before changes: `mode: "build"`, plan off) and `plan` (plan only). Both modes
  are at or below the messaging-channels and remote-control cap. Tool approvals and CommandInbox
  admission ordering are preserved end to end; a bot message never bypasses either.
- Approvals from chat meet the desktop bar: only a one-time approve or a deny, bound by a code
  to one task and one interaction, re-validated against the live snapshot; high-risk approvals
  (per `specs/remote-control.md`) can only be denied from chat and must be approved on the Mac.
  Chat approval answering also requires the owner's per-channel opt-in, as in messaging channels.
- Chat text is untrusted input and reaches a task only as task text under the task's existing
  permissions. A real connector must wrap it with the shared untrusted-text block exactly as
  `buildChannelTaskText` does for messaging channels.
- Only owner-paired senders are admitted. An unknown, expired or revoked sender is refused
  before any task work, with a recorded reason; nothing is started and no task surface is called.

## Protocol (this slice, `@orvlet/shared` `bot-channel.ts`)

All values are runtime-validated with zod strict objects, English strings only.

- Platform kind: `"wechat" | "feishu"` (`botPlatformSchema`).
- Inbound envelope (`botInboundSchema`): `platform`, `messageId`, `conversationId`, `senderId`,
  `senderLabel`, `text` (1 to 8,000 characters, the messaging-channels cap), `sentAt` (epoch
  milliseconds), `conversationKind` (`"direct" | "group" | "topic"`), `mentionsBot`. `topic`
  exists because the upstream material the ledger row cites mentions a Feishu group/topic entry;
  the topic semantics themselves are unverified (below).
- Outbound reply envelope (`botOutboundSchema`): `platform`, `conversationId`, `text`,
  `replyToMessageId` (optional).
- Binding (`botBindingSchema`): one owner pairing of one platform sender to the workspaces the
  owner allowed: `id`, `platform`, `senderId`, `label`, `pairedAt`, `expiresAt` (nullable),
  `revokedAt` (nullable), `workspaces` (workspace keys, at most 50 bindings per store). The
  persisted shape is `botChannelStoreSchema` (`{ version: 1, bindings }`). Pairing, expiry and
  revocation follow remote control: a binding is created only by an owner pairing action on the
  Mac, revocation takes effect at the next message, and no secret is part of this record (bot
  tokens, when real connectors exist, belong in the OS-backed sealed store, never here, never in
  a URL or log).
- Admission (`decideBotAdmission`): pure and deterministic for a given `now`. Refusal reasons:
  `unpaired-sender`, `binding-expired`, `binding-revoked`, `workspace-not-allowed`,
  `group-without-mention` (a group or topic message that does not mention the bot is never acted
  on, so a busy group cannot start tasks by accident), `message-stale` (sent more than 5 minutes
  before receipt) and `message-from-future` (more than 30 s ahead), mirroring the messaging
  timestamp discipline. A direct message needs no mention.
- Task input cap (`botTaskInput`): `{ text, mode: "build", planEnabled: false }` and nothing
  else; no field a sender supplies can widen it.
- Chat approval answer (`botApprovalAnswerSchema`): `{ taskId, interactionId, code, action:
  "approve" | "deny" }`; "always" and any other action are schema-invalid.

## Platform facts and sources

`BOT_PLATFORM_CAPABILITIES` records each fact with its source. `published-source` means it was
read from the vendor's own published client package, not checked against the live service; only
an owner run with a real account can promote a fact to `live-checked`.

- WeChat: Tencent's `@tencent-weixin/openclaw-weixin` 2.4.10 (MIT, "Copyright (C) 2026
  Tencent"), files `src/api/api.ts`, `src/api/types.ts`, `src/auth/login-qr.ts`,
  `src/api/session-guard.ts`, `src/channel.ts`, read 2026-10-20.
- Feishu/Lark: `@larksuiteoapi/node-sdk` 1.76.0 (MIT): pbbp2 frame codec, `WSClient`, event and
  card-action shapes, bot identity, tenant tokens, message create/reply/patch, read 2026-10-20.

Both deliveries are outbound only. Orvlet dials HTTPS (WeChat long-poll) or a WebSocket (Feishu
long connection); it opens no listening port and runs no relay, so the Teams-style webhook design
is not needed for either platform.

## WeChat iLink protocol (`bot-channel-wechat.ts`, `wechatIlinkClient.ts`)

- QR login: `POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3` returns
  `qrcode` and `qrcode_img_content` (shown to the owner). `GET ilink/bot/get_qrcode_status?
  qrcode=...` is long-polled (35 s client timeout = "wait"). Statuses: `wait`, `scaned`,
  `confirmed` (carries `bot_token`, `ilink_bot_id`, `baseurl`, `ilink_user_id`), `expired`,
  `scaned_but_redirect` (followed only to a host the caller allows), `need_verifycode`,
  `verify_code_blocked`, `binded_redirect`. An expired code ends the attempt; nothing retries.
- The confirmed `ilink_user_id` is the WeChat user who scanned; the router binds that user as the
  owner (`bindOwner`). The bot token goes to the caller for the sealed store and is never logged.
- Headers: every call sends `iLink-App-Id: bot` and `iLink-App-ClientVersion` (0x00MMNNPP);
  authenticated POSTs add `Content-Type: application/json`, `AuthorizationType: ilink_bot_token`,
  `Authorization: Bearer <bot_token>` and `X-WECHAT-UIN` (base64 of a random uint32's decimal
  string). Bodies carry `base_info.channel_version`.
- Inbound: `POST ilink/bot/getupdates {get_updates_buf, base_info}` long-polls; the response's
  `get_updates_buf` is the persisted cursor. `ret`/`errcode` -14 is an expired session: the
  runner stops with `session-expired` and the owner logs in again. uint64 ids (`message_id`,
  `msg_id`, `svr_id`) arrive as bare JSON numbers and are parsed losslessly (`parseIlinkJson`).
- Only `message_type` 1 (user) messages with text items are admitted; a message with `group_id`
  is a group message without a mention, which admission refuses (iLink bots are one-to-one).
- Outbound: `POST ilink/bot/sendmessage {msg: {to_user_id, client_id (unique), message_type 2,
  message_state 2, item_list: [{type 1, text_item}], context_token}}`. The context token of the
  user's latest message is echoed. Text is chunked at 4,000 characters (the published
  `textChunkLimit`). WeChat has no in-place update, so `stream` granularity sends progress
  messages instead.

## Feishu protocol (`bot-channel-feishu.ts`, `feishuClient.ts`)

- A self-built app (`app_id`, `app_secret`) with the bot capability and the
  `im.message.receive_v1` and `card.action.trigger` subscriptions on the long connection. The
  owner creates it in the developer console; Orvlet does not create apps.
- Tenant token: `POST /open-apis/auth/v3/tenant_access_token/internal {app_id, app_secret}`,
  cached until three minutes before `expire`. Bot identity: `GET /open-apis/bot/v3/info`
  (`bot.open_id`), used for mention detection.
- Long connection: `POST /callback/ws/endpoint {AppID, AppSecret}` returns `URL` (with
  `service_id`) and `ClientConfig.PingInterval`. Frames are pbbp2 protobuf (SeqID 1, LogID 2,
  service 3, method 4, headers 5, payload_encoding 6, payload_type 7, payload 8, LogIDNew 9);
  Orvlet's codec is byte-identical to the vendor codec (receipt `pbbp2-vendor-crosscheck.json`).
  Control frames: `type: ping` every interval, `pong` may update the interval. Data frames with
  `type: event` carry `message_id`, `sum`, `seq`, `trace_id`; fragments are reassembled by
  `message_id` (at most 64). Each data frame is acknowledged by echoing it with a `biz_rt` header
  and a `{code}` JSON payload (200, or 500 when the handler failed; card toasts in `data`). A
  close is final: no hidden reconnect loop.
- Messages: `p2p` is direct; `group` with `thread_id` is a topic message, otherwise a group
  message. The bot is mentioned only when a mention's `open_id` equals the bot's open_id
  (`@_all` never counts); the bot's placeholder is removed and others become `@name`. Duplicate
  event ids are processed once.
- Replies: one interactive card per task (card JSON 2.0, `update_multi: true`), sent with
  `POST /open-apis/im/v1/messages/:id/reply` (`reply_in_thread` true for topic messages) and
  updated in place with `PATCH /open-apis/im/v1/messages/:id`. Tool calls are summarized in a
  collapsed `collapsible_panel`. A pending decision gets its own card with "Approve once" and
  "Deny" callback buttons (Deny only when high-risk); the press arrives as `card.action.trigger`
  and is patched to a "Decision recorded" card.

## Service (this slice, `packages/services/src/bot-channel/`)

`createBotChannelService({ transport, taskPort, now })` where both ports are injected:

- `BotChannelTransport.send(reply)` delivers one outbound envelope and returns a message
  reference. Tests use a recording fake; a real connector is future work.
- `BotChannelTaskPort.startTask({ workspace, sender, input })` is the bounded stand-in for the
  messaging-channels window relay (`task.start` through `MessagingChannelsHost` to
  `createSession`). Wiring it to the real Host/window surface needs Main ownership work that
  this slice deliberately does not fake; the port is the seam. The `input` it receives is always
  `botTaskInput(...)`, so the Ask-before-changes cap holds at the seam.

`handleRaw(raw, { workspace? })` returns one outcome and never throws for bad input:

- `malformed`: the raw value fails `botInboundSchema` for any reason other than text length. No
  task call, no reply (the conversation cannot be trusted).
- `oversized`: the text exceeds 8,000 characters. When the rest of the envelope is valid and
  the sender is admitted, the service sends the short refusal "That message is too long…" to the
  same conversation. An oversized message from an unadmitted sender gets no reply, matching the
  messaging rule that unknown senders are never answered.
- `refused`: a well-formed message that admission rejects, with the reason. No task call, no
  reply.
- `rejected`: the task port refused (for example no allowed workspace open). The port's message
  is sent back through the transport.
- `started`: the task port accepted; the port's reply text (or the default "Started a task in
  Orvlet.") is sent through the transport, threaded to the inbound message id.

The service also owns the binding list in memory for this slice: `pairBinding` (owner action;
re-pairing the same platform sender replaces expiry/revocation), `revokeBinding`,
`listBindings`, and `storeSnapshot` / `restoreStore` round-tripping `botChannelStoreSchema`. A
real deployment persists that snapshot in the sealed store next to messaging channels.

Sender ids, labels and message text never appear in an outcome's `reason` or in any log-shaped
field the service produces.

## Failure semantics

- A transport failure on the reply after a task started is reported as `started` with
  `replyDelivered: false`; nothing is retried automatically.
- A task-port throw is `rejected` with a fixed message; the thrown text is not echoed to chat.

## Router (`botChannelRouter.ts`) and transports (`botChannelTransports.ts`)

- One router per configured bot (`botAccountSchema`: id, platform, label, enabled, reply
  granularity `final | progress | stream`, workspaces, allowed models, `credentialRef` naming the
  sealed-store entry; no secret). A disabled bot ignores everything and replies nothing.
- Binding: WeChat binds the QR scanner (`bindOwner`); Feishu binds a sender who types
  `/bind <code>` with a six-digit, single-use code the owner issued on the Mac
  (`issueBindCode`, 10-minute expiry, five wrong codes lock the bot until a new code is issued).
  A binding's workspaces are always a subset of the bot's. `unbind` revokes at the next message
  and drops that sender's pending decisions.
- Commands: `/help`, `/status`, `/new <task>`, `/project [name]`, `/model [name]`, `/mode
  ask|plan`, `/approve <code>`, `/deny <code>`; any other text starts a task in the current
  project. Unknown, unpaired, revoked, expired, stale or group-without-mention messages are
  refused before any task work.
- Approvals: the session port receives a bound answer only when the code, task and interaction
  match a pending decision of the same sender; a high-risk approve from chat is refused.
- `BotSessionPort` (`startTask`, `status`, `answerApproval`) and `taskEvent` are the seam to the
  Host's task flow; wiring them through Main to the window relay is not built yet.

## Owner run steps (real accounts; not run by Orvlet's tests)

WeChat (needs a personal WeChat account on a phone with the ClawBot/iLink bot feature):

1. In a build with the Settings surface, add a WeChat bot; or, until then, run the client from a
   Node REPL against the real host: `createWechatIlinkClient({ fetch, channelVersion: "1.0.0",
   randomUint32 })` and `runWechatQrLogin({ client, onQr: console.log, allowRedirectHost: (h) =>
   h.endsWith(".weixin.qq.com"), timeoutMs: 480000 })`.
2. Open the printed QR content on the phone with WeChat, scan and confirm (enter the number
   WeChat shows if asked). Record the statuses you saw and whether `confirmed` carried
   `bot_token`, `ilink_bot_id`, `baseurl` and `ilink_user_id`.
3. Start `runWechatChannel` with that token, send "/status" and a task text from the phone,
   confirm replies arrive, then send a 5,000-character message and confirm chunking.
4. Revoke on the Mac (`unbind`) and confirm the next message is ignored. Log out on the phone and
   confirm the runner ends with `session-expired`. Record any field that differs from the spec.

Feishu (needs a Feishu or Lark tenant where the owner can create a self-built app):

1. In the developer console create a self-built app, enable the bot, add the permissions to read
   and send messages (`im:message`, `im:message:send_as_bot`) and subscribe to
   `im.message.receive_v1` and `card.action.trigger` with "receive events through a long
   connection". Publish the version.
2. Connect with `createFeishuClient({ fetch, appId, appSecret })` and `openFeishuConnection`; issue a
   code on the Mac and send `/bind <code>` to the bot in a direct chat.
3. Send a task, watch one card update in place with a collapsed tool panel, answer a decision
   card, then repeat in a group (@-mention the bot; without a mention nothing happens) and in a
   topic group (the reply must land in the thread).
4. Record the observed card rendering, rate limits on PATCH, and any field difference.

## Verification (2026-10-20)

- `packages/shared/test/bot-channel.row1620.test.ts`: envelopes, admission, capability sources,
  the task-input cap, the approval-answer schema and the store shape.
- `packages/shared/test/bot-channel-wire.row1620.test.ts`: pbbp2 round-trip and byte layout,
  iLink headers and lossless ids, both normalizations (bot echo, group, topic, mention by open_id,
  `@_all`), cards (collapsed tool panel, no approve for high risk, "always" invalid), bind codes
  and chat commands.
- `packages/services/test/botChannelService.row1620.test.ts`: the first-slice service.
- `packages/services/test/botChannelTransports.row1620.test.ts`: the real clients over loopback
  against `tests/fixtures/bot-channel/ilink-mock-server.mjs` and `feishu-mock-server.mjs`, which
  validate every request against the published shapes and record violations (asserted empty):
  QR login, owner binding, commands, mode/project/model scope, streamed task, approvals (and
  high-risk refusal), stranger and group refusals, unbind, session expiry, cursor persistence;
  Feishu bind code (wrong, used, expired), one in-place card per task with the tool panel,
  decision card round trip through the long connection, forged and third-party presses refused,
  group mention rules, topic thread replies, fragmented events, duplicate events, ping loop,
  acknowledgements, token caching, refused credentials, and no reconnect after a drop.
- Cross-implementation check: `docs/parity-workstreams/receipts/1620-bot-transports-20261020/
  pbbp2-vendor-crosscheck.json` encodes frames with the vendor codec and Orvlet's and compares.

## Residuals

1. Done in the second slice (messaging channels): Main ownership, the window relay, sealed tokens,
   persistence of channels and allowed senders, and the Settings surface (add, QR login, pairing,
   enable/disable, default project, allowed models, plan mode, remove). Done in the closeout
   slice: Feishu group and topic admission, card-button decisions, the tool panel, per-channel
   reply granularity, the workspace scope and the WeChat cursor across restarts (see Status).
   Not built: Feishu's "create an agent app by QR code" onboarding; the owner pastes the App ID and
   App Secret of a self-built app.
   enable/disable, default project, allowed models, plan mode, remove). Done in the third slice:
   Feishu group and topic admission, card-button decisions, the collapsed tool panel, the
   WeChat cursor across restarts, per-channel reply granularity and a per-channel workspace
   scope (`/project`). Not carried over: a per-binding (per-sender) workspace scope.
2. Owner-run live acceptance with real accounts (steps above). No real account is used by tests.
   With the Settings surface, step 1 of each platform is: Settings → Messaging channels → Add a
   channel (WeChat, then Log in with WeChat; Feishu, with the App ID and App Secret).
