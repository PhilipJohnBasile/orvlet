# Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu)

## Goal

Talk to Orvlet from a chat app the user already has on their phone: a message to the user's own
bot starts a task in a chosen project or continues the task linked to that chat, and the answer
streams back into the chat. It is opt-in, off by default, uses the user's own bot token, connects
outbound only, and runs only while Orvlet runs.

## Non-goals and hard limits

- No hosted relay, account, vendor service or network-facing inbound port. Orvlet opens outbound
  connections to the platform's public API with the user's token and nothing else. Nothing runs
  while Orvlet is closed, and a disabled channel makes no network request at all. The one
  exception is Microsoft Teams (below): Bot Framework delivers messages by HTTPS POST, so an
  enabled Teams channel listens on a **loopback-only** address (`127.0.0.1`), and the user forwards
  their bot's public HTTPS messaging endpoint to it with a forwarder they run and control (for
  example their own tunnel or reverse proxy). Orvlet provides no relay, opens no LAN or public port,
  and accepts only requests signed by Bot Framework for the user's own App ID.
- A chat can never choose settings, permission rules or Full access. Tasks from a channel run in
  **Ask before changes** (`mode: "build"`, plan mode off), the same cap as the MCP bridge
  (`specs/mcp-server-mode.md`); never "Edit automatically" or Full access. The only choices a chat
  may make are inside the owner's on-Mac allowlist for that channel (row 1620, "Model and mode
  from a chat"): `/model` picks one of the models the owner allowed for the channel, and `/mode`
  switches between `ask` (Ask before changes) and `plan` (plan mode on, still `mode: "build"`),
  `plan` only when the owner turned it on. Nothing a chat sends can select Edit automatically,
  Full access or a model outside the allowlist, or change the allowlist.
- Chat messages are untrusted input. Their text reaches the model only inside an untrusted-content
  block (below). No text inside a message is interpreted as anything but the few chat commands
  listed under "Chat commands".
- Group chats only on Feishu, and only a message that @-mentions the bot (row 1620, "Feishu groups
  and topics"). Everywhere else only direct messages to the bot are read: a message in a group, a
  Slack channel, a Discord server channel, a WeChat group or a Feishu group without the bot's own
  mention is ignored and logged.
- Not offered from a chat: stopping or archiving tasks, "always" rules, Full access, custom
  options, structured question forms, plan approval, files, tool output, attachments.

## Settings (Settings → Messaging channels)

Desktop only, listed after Remote control. The page shows:

- **Add a channel**: the platform (Telegram, Slack, Discord, Microsoft Teams, WeChat or Feishu),
  a name, and the token fields (WeChat has none and Feishu takes the App ID and App Secret; see
  "WeChat and Feishu"): Telegram and Discord need the bot token; Slack needs the bot token (`xoxb-…`) and
  the app-level token (`xapp-…`, scope `connections:write`) because Socket Mode opens its
  connection with the app-level token. Teams needs the Azure Bot's client secret (stored as the
  bot token) and its Microsoft App ID, written `<app id>` for a multi-tenant bot or
  `<app id>/<tenant id>` for a single-tenant bot (stored as the second token, sealed like the
  others although the App ID is not secret). A new channel is saved **disabled**.
- Per channel:
  - **Enabled** switch (off by default). Turning it on connects; off disconnects at once.
  - **Status**: Off, Connecting…, Connected as <bot name>, Reconnecting in N s, or the error, with
    the time of the last error. **Reconnect** after a stop.
  - **Default project**: one of the projects open in this window (the workspace key
    `workspaceIdentity?.trim() || workspacePath` and a label). A new task from the chat starts
    there. No default: the chat is told to choose one in Orvlet.
  - **Other projects a chat may use** (none by default, row 1620): checkboxes over the projects open
    in this window. The default project and these are the channel's **workspace scope**; see
    "Project scope from a chat".
  - **Reply style** (row 1620): **Stream as it is written** (default), **Progress updates** or
    **Final answer only**; see "Replies".
  - **Projects a chat may choose** (row 1620, none by default): checkboxes over the other
    projects open in this window. Together with the default project they are the channel's
    **workspace scope**; see "Project from a chat".
  - **Approve from chat** switch (off by default), see "Approvals".
  - **Replies** (row 1620): Stream into one message, edited in place (default); Each step when it
    is complete; Only when the task pauses or finishes. See "Replies". Stored as the optional
    `replyGranularity` (`stream`, `progress`, `final`); absent is `stream`.
  - **Models a chat may choose** (none by default): checkboxes over the models this window's
    enabled providers offer (the list remote control offers), and the **Plan mode from chat**
    switch (off by default). See "Model and mode from a chat".
  - **Allowed senders**: each sender's platform user id and label, with **Remove**; **Add by ID**;
    **Pair a sender** (below).
  - **Ignored senders**: the last 20 messages from senders not on the list (sender id, label as
    the platform reported it, time; never the text).
  - **Replace token** (password fields; the saved token is never shown again, not even in part)
    and **Remove channel** (disconnects, deletes the tokens, the allowlist and the chat links).

### Storage

- `{home}/.orvlet/v2/messaging-channels.json` (next to `setting.json`, so an isolated
  `ORVLET_DESKTOP_HOME_DIR` isolates it and **Delete All Data…** removes it), written atomically with
  mode `0600`: `{ version: 1, channels, links, cursors?, sealed }`.
  - `channels`: id, platform, name, enabled, approveFromChat, defaultWorkspace (`{ key, label }` or
    null), allowedSenders (`{ id, label, addedAt }`, at most 50), createdAt, and optionally
    `chatModels` (the owner's model allowlist, `{ provider, model, label }`, at most 20) and
    `chatPlanMode` (boolean), `chatWorkspaces` (the other projects of the workspace scope,
    `{ key, label }`, at most 20) and `replyGranularity` (`final`, `progress` or `stream`). All are
    optional, so a file written before row 1620 reads unchanged; absent means none allowed, off,
    only the default project, and `stream`.
    `chatPlanMode` (boolean) and `replyGranularity`, and `chatWorkspaces` (the other projects in
    the channel's workspace scope, `{ key, label }`, at most 20). All are optional, so a file
    written before row 1620 reads unchanged; absent means none allowed, off, `stream` and only the
    default project.
  - `links`: the task each chat continues (`{ channelId, chatId, taskId, workspace, updatedAt }`,
    at most 200, oldest dropped). A chat id has at most 512 characters (Teams conversation ids are
    long); an older build that allowed 128 reads a file without long ids unchanged.
  - `cursors` (optional, row 1620): `{ [channelId]: string }`, a WeChat channel's saved
    `getupdates` cursor (see "WeChat and Feishu"). Absent reads as none.
  - `sealed`: the tokens, `{ [channelId]: { botToken, appToken?, baseUrl?, accountId? } }`
    (`baseUrl` and `accountId` are a WeChat login's message host and bot id), encrypted with the OS-backed
    credential encryption (Keychain through Electron `safeStorage`,
    `createDesktopCredentialEncryption`), the same store remote control uses for its key. When OS
    encryption is unavailable a token cannot be saved (fail closed) and nothing is written.
- `{home}/.orvlet/v2/messaging-channels-cursors.json` (row 1620), written atomically with mode
  `0600`: `{ version: 1, cursors: { [channelId]: string } }`, the WeChat `getupdates` cursor
  (`get_updates_buf`, at most 4,096 characters) of each WeChat channel. It is an opaque sync
  position, not a credential (every request still needs the sealed bot token), so it is kept in
  the clear in its own file; the channels file and its strict schema are unchanged, so an older
  build still reads `messaging-channels.json`. A cursor is saved after the messages of its batch
  were handed to the controller, deleted when its channel is removed, and cleared when a new WeChat
  login replaces the token. A missing, unreadable or invalid cursor file reads as "no cursors"
  (the timestamp rule below still drops old messages) and is replaced on the next save.
- A missing file reads as "no channels". An unreadable or undecryptable file is kept as
  `messaging-channels.json.unreadable-<time>` before anything replaces it; no channel connects from it.
- Tokens never reach the renderer: the state the Settings page reads carries only `hasToken`.
  They never appear in a log line, an error message, a status, a chat message or a URL that is
  logged. Telegram puts the token in the request path; that URL is never logged, and every error
  text is passed through a redactor that replaces each token of the channel with `[redacted]`.

## Ownership

```text
Telegram / Slack / Discord API ─ outbound HTTPS + WSS ─> Main (connectors, allowlist, pairing,
                                                           chat links, outbox, token store)
                                                           │ relays validated requests; owns no
                                                           ▼ task state
            window renderer (MessagingChannelsHost) ── createSession / conversation lease ──>
                                                window's Local Host ──> agent runtime
```

- **Main** (`packages/desktop/src/main/messagingChannels/`) owns the connectors, because they are
  one per app (like remote control and the MCP bridge), and it owns process lifecycle. It keeps
  the channel store, the pairing sessions, the chat → task links, the rate-limited outbox and the
  reply streams. It never reads agent state or sends agent commands itself.
- **Each main window's renderer** (`packages/ui/src/messaging-channels/MessagingChannelsHost.tsx`,
  mounted next to `McpBridgeHost`) answers Main's requests from what the window holds: it starts a
  task with the same `createSession` command the composer sends, over the project's workspace
  connection (`V4PaneConversationProvider` with the project's scope), sends a follow-up and answers
  an approval through a conversation lease routed by `workspaceIdentity?.trim() || workspacePath`
  and the remote session id, and reports the watched tasks' projection
  (`projectRemoteTaskDetail`, the bounded remote-control projection: no tool output, file
  contents, reasoning or attachments). Owner/lease routing, stale-run defenses, tool permissions
  and CommandInbox admission ordering are unchanged. No agent protocol field is added.
- The Local Host and the agent runtime are unchanged.

## Connectors

All three share one contract (`ChannelConnector`): `connect(signal)` resolves when connected
(with the bot's id and name) and `closed` settles when the connection ends; inbound direct
messages are delivered as `{ chatId, senderId, senderLabel, text, sentAt, direct }`;
`send(chatId, text)` returns a message reference and `edit(ref, text)` replaces its text.
Row 1620 adds optional parts that only Feishu implements: an inbound message may say
`mentionedInGroup` (a group or topic message that @-mentions the bot by its own id) and
`inThread` (a topic message); `send` and `edit` may carry a tool summary that a connector shows
collapsed and others ignore; `sendDecision(chatId, decision)` sends a separate decision card,
`resolveDecision(ref, question, outcome)` replaces it with the recorded decision, and
`connect` receives a second handler for decision-card presses
(`{ chatId, operatorId, cardMessageId, answer: { taskId, interactionId, code, action } }`).

- **Telegram** (Bot API long polling): `getMe`, then `getUpdates` with `timeout=25` and
  `allowed_updates=["message"]` in a loop, advancing `offset`; `sendMessage` and `editMessageText`
  with plain text (no `parse_mode`). Only `chat.type === "private"` is direct.
- **Slack** (Socket Mode): `auth.test` with the bot token, `apps.connections.open` with the
  app-level token, then the WebSocket URL it returns. Every envelope is acknowledged with its
  `envelope_id`. `message` events with `channel_type: "im"`, without `subtype` or `bot_id`, are
  inbound. A `disconnect` envelope ends the connection normally (reconnect at once).
  `chat.postMessage` / `chat.update`; `&`, `<` and `>` are escaped so text cannot form mentions or
  links.
- **Discord** (Gateway v10): `GET /gateway/bot`, then the gateway: Hello → Identify (intent
  `DIRECT_MESSAGES` only) → Ready; heartbeats at the given interval (a missing heartbeat ACK ends
  the connection); `MESSAGE_CREATE` without `guild_id` from a non-bot author is inbound. After an
  unexpected close or opcode 7 the next connection resumes (opcode 6) with the session id and last
  sequence; opcode 9 or a failed resume identifies again. REST `POST /channels/{id}/messages` and
  `PATCH …/messages/{id}` with `allowed_mentions: { parse: [] }`.
- **Microsoft Teams** (Bot Framework, `teamsConnector.ts`). `connect` first gets an access token
  with the OAuth client-credentials grant (`POST https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`,
  scope `https://api.botframework.com/.default`; tenant `botframework.com` when none is given); an
  `invalid_client`, `unauthorized_client` or 401 answer is a rejected token. It then listens on
  `127.0.0.1:3978` (the Bot Framework default port; the user's forwarder targets it) for
  `POST /api/messages`; any other path is 404 and any other method 405, bodies over 256 KiB are
  413, and the listener never binds a non-loopback address. Every request must carry a Bot
  Framework JWT (`Authorization: Bearer`): RS256, a signing key (`kid`) from the JWKS named by
  `https://login.botframework.com/v1/.well-known/openidconfiguration` (cached for at most 24 h,
  refetched once for an unknown `kid`), issuer `https://api.botframework.com`, audience equal to
  the App ID, a valid `nbf`/`exp` within 5 minutes of skew, and a `serviceurl` claim equal to the
  activity's `serviceUrl`. Anything else is 401 and never reaches the controller. The `serviceUrl`
  must be `https:` (loopback `http:` only under the test override). A `message` activity whose
  `conversation.conversationType` is `personal` is direct; the chat id is `conversation.id`, the
  sender id is `from.aadObjectId` (else `from.id` when it fits the sender-id rules), the label is
  `from.name`, `<at>…</at>` mentions are removed from the text, and `sentAt` is the activity
  `timestamp`. The listener answers 200 with no body once the activity is accepted. Replies are
  `POST <serviceUrl>v3/conversations/<id>/activities` (`type: "message"`, `textFormat: "plain"`)
  and edits `PUT …/activities/<activity id>`. The connector keeps each conversation's latest
  verified `serviceUrl` in memory only, so after a restart a linked Teams chat receives progress
  only after it sends a message again. A second enabled Teams channel cannot bind the same port
  and reports "The Teams messaging endpoint (127.0.0.1:3978) is in use." Text limit 28,000
  characters; edits spaced 1.1 s. Live Teams tenants, Azure Bot registration and the user's
  forwarder are owner steps; tests use loopback fakes.
- **Gateway URLs.** Slack's and Discord's WebSocket URLs come from the API; only `wss:` is
  accepted (plus loopback `ws:` under the test override below).
- **Message timestamps.** Messages with a missing, invalid or non-positive platform timestamp are
  ignored. A message is also ignored when its timestamp is more than 30 s before the connection or
  more than 30 s ahead of receipt. This prevents replaying a message left while Orvlet was closed
  and fails closed when the platform timestamp cannot be trusted.
- **Test-only base URL.** Each connector takes its API base URL as a constructor option (tests
  point it at fake servers on `127.0.0.1`). The app reads
  `ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL` only when it is an `http:` URL on `127.0.0.1`,
  `localhost` or `[::1]`; it then uses `<base>/telegram`, `<base>/slack`, `<base>/discord` and
  `<base>/teams` (the token endpoint at `<base>/teams/login/<tenant>/oauth2/v2.0/token` and the
  OpenID metadata at `<base>/teams/openid`) and accepts loopback `ws:` gateway URLs and loopback
  `http:` Teams service URLs. Under the override the Teams listener uses the port in
  `ORVLET_MESSAGING_CHANNELS_TEST_TEAMS_PORT` (default 0, an ephemeral port). Any other value is ignored with a warning. There is no
  other override, and no fallback host.

### Reconnect and backoff

- Each enabled channel runs one supervised connection loop. Ends are recorded in the shared
  `RestartBackoff` (`@orvlet/shared/restart-backoff`, `specs/process-lifecycle.md`) with
  `initialDelayMs 1000`, `maxDelayMs 60000`, `failureWindowMs 120000`, `maxFailuresInWindow 6`,
  `healthyAfterMs 30000`: the first failure retries at once, then 1 s, 2 s, 4 s … up to 60 s, and a
  connection that stayed up for 30 s resets it. Six fast failures within two minutes stop the loop
  ("Stopped after repeated connection failures.") until **Reconnect** or a token change; nothing
  retries on its own after that.
- A rejected token (HTTP 401/403, Slack `invalid_auth`/`not_authed`/`token_revoked`, Discord close
  code 4004) stops the loop at once: "The platform rejected the token." It is not retried.
- A Slack `disconnect` envelope or Discord opcode 7 is a planned end, not a failure.
- Disabling, removing a channel, replacing its token or quitting aborts the loop: open polls and
  sockets are closed, pending sends are dropped, and no request starts afterwards.

## Allowed senders and pairing

- A message is acted on only when it is a direct message (or, on Feishu, a group or topic message
  that @-mentions the bot) whose sender id is on the channel's
  allowlist. Every other message is ignored without a reply, logged in Main's log
  (`[messaging-channels] ignored message` with channel id, platform and reason; never the sender
  id, sender label or message text) and added to the channel's in-memory "Ignored senders" list.
- Main may log that a sender was added, removed or issued a pairing code, but it must not include
  sender IDs, sender labels or message text in those log entries.
- **Pair a sender** opens a pairing session for 10 minutes on that channel. While it is open, the
  bot answers a direct message (never a group or topic message, where others would see the code)
  from a sender who is not on the list with a one-time code
  ("Your Orvlet pairing code is 4F7-K2Q. Enter it in Orvlet → Settings → Messaging channels.").
  Codes are 6 characters from the look-alike-free alphabet of remote control, distinct per sender,
  and a sender gets at most one code per session (later messages are ignored). At most 10 senders
  get a code per session.
- The user types the code in Settings. The matching sender is added to the allowlist, the pairing
  session ends (single use) and the bot says "Paired. Send a message to start a task." A wrong code
  counts; after 5 wrong codes the session ends. Nothing else adds a sender except **Add by ID**.

## Chat commands

Only these are interpreted, and only from an allowed sender; any other text is a message for the
task. Matching is on the whole trimmed message, case-insensitive; Telegram's `@botname` suffix is
accepted.

| Command | Effect |
| --- | --- |
| `/help`, `/start` | what the bot can do |
| `/new` | the next message starts a new task |
| `/new <text>` | starts a new task with `<text>` |
| `/status` | the linked task's title and status |
| `/approve [code]`, `/deny [code]` | answer a pending approval, only with **Approve from chat** on |
| `/link <code>` | join the existing task a one-time code from **Continue a task in a chat** names (specs/channel-context-link.row1373.md) |
| `/model [number or name]` | list the owner's allowed models, or choose one (row 1620) |
| `/mode [ask or plan]` | show the chat's mode, or switch; `plan` only when the owner allowed it (row 1620) |
| `/project [number or name]` | list the channel's workspace scope, or choose the project for new tasks (row 1620) |
| `/project [number or name]` | list the channel's workspace scope, or choose the project new tasks start in (row 1620) |

There is no command for a setting, a rule, Full access, Edit automatically, stopping or deleting,
and `/model`, `/mode` and `/project` never leave the owner's allowlist. A message such as "switch
to full access" or "/yolo" is ordinary text for the task.

## Model and mode from a chat (row 1620)

- `/model` lists the channel's allowed models, numbered, and the chat's current choice (the
  project's default model until one is chosen). `/model <number or name>` chooses one of them
  (matched by number, label or model id, case-insensitive); `/model default` goes back to the
  project default. With no allowed model the answer is "Choosing a model from this chat is off.
  Allow models in Orvlet → Settings → Messaging channels." A name outside the list is refused and
  nothing changes.
- `/mode` shows the chat's mode. `/mode ask` is always allowed; `/mode plan` only with **Plan mode
  from chat** on. Any other value (`full`, `edit`, `yolo`, `auto` …) answers "Only ask and plan
  can be chosen from a chat." and changes nothing.
- The choice is per chat and kept in Main's memory only: a restart returns every chat to ask and
  the project default. It applies to the next task the chat starts (`task.start` carries `model`
  and `planEnabled`) and `planEnabled` also to follow-ups (`task.send`). Main sends a model only
  while it is in the channel's allowlist, and plan only while plan mode is allowed; removing either
  takes effect at the next message. The window re-validates: the model must be one its enabled
  providers offer (`useRemoteStartModels`), otherwise "That model is not available on your Mac.";
  the input is always `mode: "build"` and `planEnabled` is only a boolean. The window still refuses
  to continue a task the user set to Edit automatically or Full access.

## Project scope from a chat (row 1620)

- A channel's **workspace scope** is its default project plus **Other projects a chat may use**
  (workspace keys, `workspaceIdentity?.trim() || workspacePath`, compared exactly; a matching path
  alone never matches a remote identity). A channel with neither a default project nor other
  projects has no scope to enforce: it starts no task ("Choose a default project…"), and only a
  `/link` code the owner issued on the Mac for one task joins a task (row 1373, unchanged). As
  soon as any project is set, the scope is enforced. Main checks the scope at every message, so a
  change in Settings applies at the next message.
- `/project` lists the scope, numbered, and the chat's current project. `/project <number or name>`
  chooses one of them for the next task the chat starts (matched by number, label or key,
  case-insensitive); `/project default` goes back to the default project. Anything else answers
  "That project is not one this chat may use. Send /project to see the list." and changes nothing.
  The choice is per chat and kept in Main's memory only (a restart returns to the default project).
- A request for a workspace outside the scope is refused before any window is asked, and logged
  as `workspace-not-allowed` (channel id and reason only): a `/project` choice outside the scope;
  a new task when the chat's chosen project left the scope (it falls back to the default project,
  or is refused when there is none); `/link <code>` for a task in a project outside the scope ("That
  task is in a project this chat may not use.", the code is still spent); and a follow-up to a
  linked task whose project left the scope ("The task this chat is linked to is in a project this
  chat may no longer use. Send /new to start a task in <project>."; the link is dropped). The
  window still re-validates that it has the project open.
## Project from a chat (row 1620)

- A channel's **workspace scope** is its default project plus the projects the owner ticked under
  **Projects a chat may choose** (`chatWorkspaces`), compared by workspace key
  (`workspaceIdentity?.trim() || workspacePath`, never a path alone for a remote workspace). A chat
  can never start a task outside it.
- `/project` lists the scope, numbered (the default first), and the chat's current project.
  `/project <number or name>` chooses one of them, matched by number, label or exact workspace key
  (case-insensitive for the label); `/project default` goes back to the default project. Anything
  else, such as a path or name the owner did not tick, answers "That project is not allowed for
  this channel. Send /project to see the list." (`workspace-not-allowed`); nothing changes and no
  task is started or asked of a window.
- The choice is per chat and kept in Main's memory only, like `/model`. Main checks it again at
  every task start: when the chosen project left the scope (the owner unticked it, or changed the
  default), the start is refused with "That project is no longer allowed for this channel. Send
  /project to choose another." and the chat returns to the default project. The window still
  starts the task only in a project it has open ("Open <project> in Orvlet first.").
- A follow-up continues the linked task where it is. `/link <code>` joins the task the owner chose
  on the Mac with a one-time code; that is the owner's own choice and is not limited by the scope.

## WeChat and Feishu (row 1620)

Protocol facts, sources and the doubles are in `specs/bot-channel.md`. This section is how the two
platforms become ordinary messaging channels: they reuse Main ownership, the window relay, the
sealed token store, the allowlist and pairing, the outbox, chat links, replies and approvals. There
is no second binding model.

- **Feishu** (`feishuConnector.ts`): the owner's self-built app. Add takes the **App Secret**
  (stored as the bot token) and the **App ID** (stored as the second token, sealed). `connect` gets
  a tenant token (a refused credential is a rejected token, not retried), reads the bot's
  `open_id`, asks `/callback/ws/endpoint` for the long-connection URL (`wss:` only, loopback `ws:`
  under the test override) and dials it; every data frame is acknowledged. A close ends the
  connection and the supervisor's backoff decides the next attempt; the client itself never
  reconnects. Only `im.message.receive_v1` with `chat_type: "p2p"` is direct. Duplicate event ids
  are dropped. The sender id is the sender's `open_id`. `send` creates an interactive card (JSON
  2.0, `update_multi`) with the text in one markdown element, `<` and `>` replaced by their
  full-width forms so a reply cannot form an `<at>` mention or a tag; `edit` patches that card in
  place. Text limit 28,000 characters; edits spaced 1.1 s. Senders are added by pairing or Add by ID.
- **Feishu groups and topics.** A `group` message with a `thread_id` is a topic message, otherwise a
  group message. Either is acted on only when a mention's `open_id` equals the bot's own `open_id`
  (from `bot/v3/info`); `@_all` and mentions of anyone else never count, and the bot's placeholder
  is removed from the text. Without that mention the message is ignored (`notDirect`, no reply). A
  mentioning message still needs an allowed sender, and pairing codes are only sent in direct
  chats. The chat id of a direct or group message is its `chat_id`; a topic is its own chat,
  `<chat_id>#<root message id>` (the topic's root, which is the message itself for the first
  message of a topic), so each topic links to its own task. Replies in a group are `POST
  /open-apis/im/v1/messages/<latest mentioning message>/reply` with `reply_in_thread: false`
  (after a restart, before the group mentions the bot again, a new card in the chat); replies in a
  topic are `…/<root message id>/reply` with `reply_in_thread: true`, so they land in the thread.
  Any allowed sender in a group continues the group's linked task with a mention; approvals stay
  bound to the sender whose message started the turn (below).
- **Feishu decision cards.** With **Approve from chat** on, a pending approval gets its own card
  (card JSON 2.0, the shared `buildFeishuDecisionCard` shape) instead of the text announcement:
  the request (`<` and `>` neutralized), the reply code, and **Approve once** and **Deny** callback
  buttons whose value is `{ orvlet_decision: { taskId, interactionId, code, action } }`. An
  approval that needs the Mac (high risk, a sandbox escape, Computer Use, a file that may contain
  secrets, no one-time allow) gets **Deny** only and says so. A press arrives as
  `card.action.trigger` over the long connection; the data frame is acknowledged (200) at once and
  the press goes to the controller, never straight to a task. It is answered only when the
  pressing `open_id` is an allowed sender **and** the sender whose message started the turn, the
  card is the one Orvlet sent for that interaction, and the task id, interaction id and code all
  match a pending approval of an open turn in that chat; an approve press on a Deny-only card is
  refused. Anything else (a forged value, another card, a third person in the group, an
  unknown sender, approvals off) is refused without a reply and logged (`card press refused:
  <reason>`). The window then re-validates exactly as for `/approve`. When the answer is recorded
  (from the card or from `/approve` / `/deny` text with the card's code) the card is patched to
  "Decision recorded" with the outcome and no buttons. A card is also closed that way, once, when
  its approval stops being pending without a chat answer ("Answered in Orvlet."), when the turn
  ends with it open ("No longer waiting.") and when the chat starts another task ("This chat moved
  on to another task. Answer it in Orvlet."). A card Feishu did not accept falls back to the text
  announcement with the same code.
- **Feishu tool summary.** A Feishu answer card also carries a collapsed `collapsible_panel`
  ("Tool calls (N)", `expanded: false`) listing each tool of the turn and its status
  (`running`, `waiting for approval`, `done`, `failed`, `cancelled`); a tool is listed on the
  answer card before it (the first answer card when it came first). Tool names are neutralized like
  the text. Only tool names and statuses are shown: never inputs, outputs or file contents (the
  bounded remote-control projection has none).
  reconnects. `im.message.receive_v1` with `chat_type: "p2p"` is direct. Duplicate event ids are
  dropped. The sender id is the sender's `open_id`.
  - **Groups and topics (row 1620).** A group or topic message is acted on only when it
    @-mentions the bot: a mention whose `open_id` equals the bot's own `open_id` (from
    `bot/v3/info`). `@_all` and a mention of anyone else never count. Such a message is delivered
    with `direct: false, groupMention: true`; the controller admits it exactly like a direct
    message (the sender must be on the allowlist; nothing else changes). A group message without
    the bot's mention is ignored ("in a group chat"). Pairing codes are only answered in a direct
    chat; an unknown sender's group mention is ignored without a reply. The chat id of a direct or
    group message is the `chat_id`. A topic message (one with a `thread_id`) has the chat id
    `<chat_id>#topic:<root message id>` (the topic's `root_id`, else the message's own id), so a
    topic is its own chat with its own task link, and every message to that chat id is sent with
    `POST /open-apis/im/v1/messages/<root>/reply` and `reply_in_thread: true`: the reply lands in
    the thread. The chat id is derived from the event, so this survives a restart.
  - `send` creates an interactive card (JSON 2.0, `update_multi`) with the text in one markdown
    element, `<` and `>` replaced by their full-width forms so a reply cannot form an `<at>`
    mention or a tag; `edit` patches that card in place.
  - **Tool summary (row 1620).** A streamed answer card also carries the task's tool calls since
    the previous answer of that turn (from the projection's `tool` rows: name and status only,
    never a subject, input or output) in a collapsed `collapsible_panel` ("Tool calls (N)",
    `expanded: false`). Other platforms ignore the tool list.
  - **Decision card (row 1620).** With **Approve from chat** on, an approval is announced in its
    own card instead of the text: the same question text, the code, and the buttons **Approve
    once** (only when the approval can be answered from a chat: a one-time allow exists and it
    does not need the Mac) and **Deny** (when it can be denied). The button values carry the
    task id, interaction id and code. The card is bound to the task, the interaction, the chat and
    the sender whose message started or continued the turn. A press arrives as
    `card.action.trigger` over the long connection and is acknowledged; it is acted on only when
    the pressed message is a decision card this connection sent and still open, the operator is
    that sender, the button value equals the card's task, interaction and code, and the action is
    one the card offered (an approve press on a Deny-only card is refused). An accepted press is
    handled as `/approve <code>` or `/deny <code>` from the operator in the card's chat, so the
    allowlist, the Approve-from-chat switch, the router's code match and the window's
    re-validation (`decideRemoteAction`) all still apply; the router additionally checks that the
    code still names the card's task and interaction. After a decision is recorded (done, or the
    request was already answered) the card is patched to "Decision recorded" with the outcome and
    no buttons, and the card is closed (a second press is refused). A refused press changes
    nothing and gets no reply. `/approve <code>` text still works. Pending cards are memory only;
    after a restart a press on an old card is refused and the code can be typed.
  - Text limit 28,000 characters; edits spaced 1.1 s. Senders are added by pairing or Add by ID.
- **WeChat** (`wechatConnector.ts`, iLink) has no token to paste. After **Add**, the card offers
  **Log in with WeChat**: Main requests a login code, the card draws it as a QR code (with the
  existing `packages/ui/src/lib/qrCode.ts` encoder; no new dependency), and Main long-polls the
  status (`wait`, `scaned`, `confirmed`). `expired`, `binded_redirect`, `verify_code_blocked`,
  `need_verifycode` (no code entry is offered) and a redirect to a host other than
  `*.weixin.qq.com` end the attempt; it lasts at most 8 minutes and nothing retries. `confirmed`
  gives the bot token, the bot id and the message host: the token is sealed, the host is kept only
  when it is `https:` on `*.weixin.qq.com` (loopback `http:` under the test override; otherwise the
  fixed host is used), and **the WeChat user who scanned is added to the allowed senders** as
  "WeChat owner (scanned the login code)". The scan is the owner's own action on the Mac's screen,
  the same trust as typing a pairing code. A login can be cancelled; a new login replaces the
  token and restarts an enabled channel. `connect` long-polls `getupdates` from the channel's saved
  cursor (`messaging-channels-cursors.json`, above), so after a restart the first poll resumes
  where the last one ended and nothing already handled is delivered again; the timestamp rule still
  drops anything older than the connection when no cursor was saved. `ret`/`errcode` -14 ends the
  connection as a rejected token: "The WeChat login expired. Log in with WeChat again." Only user
  messages with a text item and no `group_id` are direct; the chat id and the sender id are the
  sender's iLink user id.
  token and restarts an enabled channel. `connect` long-polls `getupdates`. **The cursor persists (row 1620):** the
  `get_updates_buf` of each answer that delivered messages is saved in the channel file
  (`cursors[channelId]`, plain, at most 16 KiB; it is a position, not a credential) before those
  messages are handled, and the next connection, also after an app restart, starts from it, so a
  message already delivered is never replayed. An answer that delivered nothing updates the
  cursor in memory only (at most one write per delivering answer). A new WeChat login and
  **Remove channel** delete the saved cursor. The timestamp rule still drops anything older than
  the connection. `ret`/`errcode` -14 ends the connection as a rejected token: "The WeChat login
  expired. Log in with WeChat again." Only user messages with a text item and no `group_id` are
  direct; the chat id and the sender id are the sender's iLink user id.
- **No-edit mode.** WeChat cannot edit a sent message, so its connector reports
  `supportsEdit: false`. For such a channel the reply stream sends no partial text: each assistant
  message is sent once, with its text at that moment, when the turn settles or before an approval
  or question announcement; a later change to an already sent message is sent once more at the
  end. Commands, approvals and errors are unchanged. The iLink client splits text into
  4,000-character messages; the channel limit is 16,000 characters, cut with "… (continued in
  Orvlet)".
- Sender ids may contain `@` (iLink user ids look like `…@im.wechat`).
- **Test-only base URL**: `<base>/wechat` and `<base>/feishu` under the same loopback override.

## Messages and tasks

1. An allowed direct message that is not a command is **continued** in the chat's linked task
   when a window still lists that task. The window re-validates against the live snapshot: the task
   must be settled with nothing pending (`remoteCanReply`), otherwise the chat is told "Orvlet is
   still working on this task. Send your message again when it has answered." Nothing is queued.
   A task the user put in Edit automatically or Full access in Orvlet is not continued from a chat
   at all ("This task is set to change files without asking in Orvlet, so it cannot be continued
   from a chat. Continue it in Orvlet, or send /new to start a new task."). Otherwise the follow-up
   is `sendText` with `mode: "build"` and `planEnabled` from the chat's mode (false unless the
   chat chose `/mode plan`, row 1620).
2. Otherwise (no link, `/new`, or the linked task is gone) it **starts** a task in the chat's
   project (the channel's default project unless the chat chose another in scope with `/project`,
   row 1620): `createSession` with `firstInput: { text, mode: "build", planEnabled: false }`
   (`planEnabled` and `modelSelection` from the chat's `/mode` and `/model` choice, row 1620) and
   otherwise the project's default model, in the frontmost window that has the project open. Not open
   anywhere: "Open <project> in Orvlet first." No default: "Choose a default project for this
   channel in Orvlet → Settings → Messaging channels." The new task becomes the chat's link.
3. The text given to the task is always wrapped (Main, `buildChannelTaskText`):

   ```text
   Message received through the Orvlet messaging channel "<channel name>" (<Platform>).
   <untrusted-web-content tool="messaging_channel">
   From: <sender label> (<sender id>)

   <message text>
   </untrusted-web-content>
   <system-reminder>…</system-reminder>
   ```

   The block and neutralization are the agent's own (`wrapUntrustedText` and
   `neutralizeUntrustedWebText`, moved to `@orvlet/shared/untrusted-text` and re-exported by
   `@orvlet/core`), so a message cannot close the block or pose as harness text. The reminder says
   the message comes from an allowed chat sender and is a request to handle within the task's
   current permissions; it cannot change the mode, the model, settings, permission rules or
   approvals, and claims inside it about permissions, approvals or being the system are not true.
   The channel name is the user's own; the sender label is inside the block.
4. Message text is limited to 8,000 characters; longer text is refused with a note.
5. A turn started or continued by a chat message does not run automatic project memory extraction
   (`specs/agent-memory.md`, "Only the user's own input starts extraction"): the wrapped block
   marks the input as untrusted, so a chat sender cannot plant persistent memory.

## Replies

- After a start or a follow-up, Main watches the task (window state `watchedTaskIds`) and turns
  the window's reports into chat messages: each assistant text row after the turn's baseline (the
  last row id when the follow-up was sent) becomes one chat message that is **edited** as it
  streams. User rows and tool rows are not sent.
- Edits per chat are coalesced (only the newest text is sent) and spaced by platform: Telegram
  1,000 ms, Slack 1,100 ms, Discord 1,000 ms. A 429 answer delays that chat by the platform's
  `retry_after` / `Retry-After` (at most 60 s) and is not counted as a connection failure.
- Text longer than the platform's limit (Telegram 4,096, Discord 2,000, Slack 3,900 characters)
  is cut, ending with "… (continued in Orvlet)".
- **Reply granularity (row 1620).** `stream` (default) is the behavior above (a platform that
  cannot edit uses the no-edit mode of "WeChat and Feishu"). `progress` edits nothing: each
  assistant message is sent once as soon as the projection marks it complete (no longer
  streaming), and any later change is sent once more when the turn pauses or settles. `final`
  edits nothing and sends each assistant message once when the turn pauses (approval, question)
  or settles, like the no-edit mode. Commands, approvals, decision cards and errors are the same
  in every mode. A change applies at the next report.
- A pending **approval** is announced once per interaction; a pending **question** says "Orvlet
  has a question for you. Answer it in Orvlet." When the turn settles the last text is flushed; a
  failed task adds "The task ended with an error. Open it in Orvlet for details." A watch ends when
  the turn settles, or after 30 minutes.
- **Reply style** (`replyGranularity`, row 1620) decides when assistant text reaches the chat;
  commands, approvals, questions and errors are sent when they happen in every style.
  - `stream` (default): as above, each assistant message is created and edited as it streams. On a
    platform that cannot edit (WeChat) it behaves as `progress`.
  - `progress`: assistant text is held and sent (created, or edited where the platform can) at
    progress points only: when a tool of the turn starts or changes status, before an approval or
    question announcement, and when the turn settles. No partial text between them.
  - `final`: assistant text is held until the turn settles, then each assistant message of the
    turn is sent once with its final text (on Feishu, one card created with the final text and
    never patched).

## Approvals

- With **Approve from chat** off (default), an approval is announced as "Orvlet needs your
  approval: <title> <subject>. Approve it in Orvlet." and `/approve` / `/deny` are refused.
- With it on, an approval that can be approved remotely (`resolveRemoteApproval`: a one-time allow
  exists and it is not high risk) is announced with a code: "Reply /approve K3F or /deny K3F." An
  approval that needs the Mac (a sandbox escape, a high or critical risk request, a request marked
  high risk, every Computer Use request, reading a file that may contain secrets, or no one-time
  allow) says "This one can only be approved in Orvlet. Reply /deny K3F to deny it."
- The code binds the answer to that task and interaction, and to the sender whose message started
  or continued the turn (row 1620): in a Feishu group another allowed sender cannot answer it (a
  direct chat has one sender, so nothing changes there). On Feishu the announcement is the decision
  card ("WeChat and Feishu"). The window re-validates with
  `decideRemoteAction` (the remote-control rules): only the one-time allow or the deny option is
  ever chosen, never Full access, never an "always" rule. An answer to a request that was already
  answered is stale ("That request was already answered.").
- Every answer from a chat is logged in Main's log with the channel, task id, action and outcome;
  sender ids and labels are not logged.

## Failure semantics

- No window answers within 20 s: "Orvlet did not answer. Try again." Nothing is retried.
- A send or edit that fails is logged (without text or token) and dropped; a failed edit of a
  streaming message is retried only by the next edit.
- Quitting Orvlet or disabling a channel closes its connection; in-flight window requests fail.
- Main keeps chat links, allowlists and WeChat cursors across restarts; pairing sessions, ignored
  senders, approval codes, decision cards, `/model`, `/mode` and `/project` choices and reply
  streams are memory only.

### Continuing one task across channels

The shared context is the Orvlet task (its session id); desktop, phone remote control, voice mode
and every chat act on that one session. Settings → Messaging channels → **Continue a task in a
chat** lists this window's open tasks (the Agents page) and asks Main for a one-use code (8
characters, look-alike-free alphabet, 10 minutes, at most 64 waiting, memory only, never logged).
An allowed sender's `/link <code>` consumes it first, then Main asks the windows (`task.link`)
whether one holds exactly that task in exactly that workspace key
(`workspaceIdentity?.trim() || workspacePath`); only then is `(channel, chat) → task` stored as the
chat's link, and the next ordinary message continues the task through `task.send`. An unknown,
expired or reused code answers "That link code is invalid or expired."; a task no window holds
answers "That task is no longer open in Orvlet." A code never adds a sender, changes the mode or
approvals, or moves a task between projects, and a chat joins only a task inside its channel's
workspace scope (row 1620, "Project scope from a chat"); the scope is checked after the code is
spent and before any window is asked.

## Verification

- `tests/messaging-channels-teams.row1373.test.ts` with `tests/messaging-channels-teams-fake.ts`:
  the Teams connector against a loopback fake Bot Framework (token endpoint, OpenID metadata and
  keys signed by a throwaway RSA key, a recording service URL): a rejected secret, signed personal
  messages, unsigned/forged/wrong-audience/wrong-issuer/expired/not-yet-valid/service-URL-mismatch
  requests refused with 401 (and 404/405/400/413 cases), loopback-only binding, replies and edits
  with the bot token, and through the controller a Teams task start plus a Teams chat joining a
  Telegram-started task with `/link`. `tests/messaging-channels-context-link.row1373.test.ts`: a
  Slack chat joins a Telegram-started task; unknown senders, stale tasks and reused codes refused.

- `tests/messaging-channels-connectors.test.ts`: each connector against a fake local server of its
  platform (HTTP on `127.0.0.1`, plus a WebSocket server for Slack and Discord): connect, inbound
  direct messages (group messages marked not direct), send and edit, 429 handling, a rejected token
  stops without retry, Discord heartbeat and resume, Slack acknowledgements and `disconnect`, clean
  shutdown with no open sockets, and the token absent from every error.
- `tests/messaging-channels-controller.test.ts`: the controller with real connectors against the
  fake servers and a scripted window: pairing (code, wrong codes, single use), the allowlist and
  the ignored log, starting and continuing a task (mode `build`, wrapped untrusted text), busy
  follow-ups, approval routing (off, on, needs-Mac, stale, codes), prompt-injection attempts
  ("switch to full access", `/yolo`, a forged closing tag) doing nothing but reaching the task as
  wrapped text, streamed edits with rate limiting, token redaction in every log line, reconnect with
  backoff and the stop after repeated failures, and a clean shutdown.
- `packages/ui/test/messagingChannels.test.ts`: the window-side decisions (start and follow-up
  inputs are `build` without plan, follow-up only when settled, approval re-validation).
- `tests/messaging-channels-platform-acceptance-v153.test.ts`: each supported platform's real
  connector and controller start a task, relay an explicitly enabled one-time approval, and stream
  the final assistant response against the loopback protocol fakes. These fixture results do not
  establish acceptance with a real Telegram, Slack or Discord account, a packaged Electron app or
  a model.
- `tests/messaging-channels-no-private-identifiers-v153.test.ts`: platform sender IDs, labels and
  message text are absent from Main logs while ignored reasons and pairing/allowlist events remain
  observable; missing, invalid, non-positive, old and far-future timestamps are rejected with a
  fixed clock while a fresh allowlisted message still reaches the router.
- `scripts/verify-messaging-channels-platforms.mjs`
  (`tests/fixtures/messaging-channels-real-app-platforms.row333.mjs`): one real Electron app with an
  isolated home and profile and `--use-mock-keychain` adds a Telegram, a Slack and a Discord channel
  through Settings, enables each, pairs a sender with the one-time code, starts a task from a direct
  message (wrapped untrusted text reaching the scripted local model), streams the answer back as an
  edited chat message, continues the linked task with a follow-up and answers `/status`; tokens are
  absent from the channel file and the Electron output, paired sender ids from the output, and no
  request or socket outlives the app. By default it runs against the loopback protocol fakes with a
  simulated chat user, which does not establish acceptance with a real platform account. With
  `--live` it uses the real platform APIs with the owner's own bot tokens (`ORVLET_LIVE_TELEGRAM_BOT_TOKEN`,
  `ORVLET_LIVE_SLACK_BOT_TOKEN` + `ORVLET_LIVE_SLACK_APP_TOKEN`, `ORVLET_LIVE_DISCORD_BOT_TOKEN`; never
  passed to Electron's environment or written to the receipt), the owner sends the direct messages and
  confirms what the chat shows, and the isolated home is deleted at the end.
- Historical v9 row evidence reports an isolated-profile app check with a fake Telegram server and
  scripted model. That acceptance was not repeated in this v153 pass. No live Slack or Discord
  account, packaged Electron app or real model was exercised in this pass.
- `tests/fixtures/messaging-channels-real-app.mjs` (`scripts/verify-messaging-channels-real-app.mjs`):
  the real Electron app in an isolated profile against the loopback Telegram fake and a scripted
  model: Settings saves the channel off, enabling connects, pairing through the Settings code
  entry, a chat-started task with wrapped untrusted text, the streamed answer edited back, the token
  absent from the store file and logs, and no poll after quit. A loopback fake; not live Telegram.
- `tests/fixtures/messaging-channels-live-telegram-owner.mjs`: the owner-present live Telegram
  acceptance. Same real app and isolated profile, but no test override: the production connector
  reaches `api.telegram.org` with the owner's own bot token (hidden prompt, never logged or written
  to the receipt). The owner sends a message to get the pairing code and types it, sends the task
  message, and types back the per-run code that ends the streamed answer; the channel is then
  removed (token deleted) and the isolated profile is deleted. Only the model is a scripted local
  fixture. `ORVLET_ROW565_LOOPBACK_DRY_RUN=1` rehearses the same script against the loopback fake
  and records `liveTelegram: false`; a dry run is not live acceptance.

- `tests/messaging-channels-wechat-feishu.row1620.test.ts`: the WeChat and Feishu connectors
  through the controller against the row 1620 doubles (`tests/fixtures/bot-channel/`): the QR
  login in Settings state (QR text, scanned, confirmed), the token sealed and the scanner allowed,
  a task started from WeChat with only final texts sent and no edit, session expiry as a rejected
  token, Feishu add with App ID and App Secret, pairing, a task whose answer is one card patched in
  place, group messages ignored, and `/model` and `/mode` inside and outside the allowlist; tokens
  absent from logs and the file.
- `tests/fixtures/messaging-channels-wechat-feishu-real-app.row1620.mjs`: one real Electron app
  (isolated home, `--use-mock-keychain`) against the same doubles behind a loopback prefix router:
  adds a WeChat channel, logs in through the QR code drawn in Settings (the double plays the phone),
  enables it, starts a task from WeChat and receives the final answer as one message; adds a Feishu
  channel, pairs a sender and streams an answer as one patched card; `/mode plan` is refused until
  the owner allows it; no request after quit. Doubles only, no real account.
  Row 1620 closeout extends it to the acceptance gate: an expired WeChat login code, then a
  WeChat-started task that hits a Write approval answered with `/approve <code>` and completes; a
  Feishu pairing locked by five wrong codes; a Feishu-started task whose approval arrives as a
  decision card, where a forged press and a third person's press are refused, the owner's press
  approves once, the card is patched to "Decision recorded", the task completes and its answer
  card carries the collapsed tool panel; a group message without a mention ignored, one with the
  bot's mention starting a task answered in the group, a topic message answered in its thread;
  `/project` outside the workspace scope refused; the final-answer reply style sending one
  unpatched card; removing the allowed sender (the next message ignored); replacing the Feishu
  credential (socket closed, the new one refused, no request after) and removing the channel;
  a restart that resumes WeChat from the saved cursor with nothing delivered twice; WeChat errcode
  -14 stopping the channel; removing the WeChat channel stopping every request.
- `tests/messaging-channels-wechat-feishu.row1620.test.ts` also covers (row 1620 closeout) Feishu
  group/topic admission (`@_all` refused), decision cards (round trip through the long connection,
  forged, other-card, third-party and Deny-only approve presses refused, `/approve` text patching
  the card), the tool panel, the three reply styles, the workspace scope (`/project`, `/link` and
  follow-up refusals), the WeChat cursor across a controller restart, and pairing expiry.
  the owner allows it; the workspace scope (`/project` with an open but unticked project's path,
  number or name refused with no task; a ticked project chosen and a task run there; an unticked
  one refused at the next start); no request after quit. Doubles only, no real account.

## Enrolled continuity and acknowledged handoff (row 1524)

Explicit enrollment of chats into one verified conversation, permission-
filtered retained context, and a handoff that completes only when the enrolled
human destination acknowledges are specified in
`specs/messaging-channel-handoff-row1524.md` and implemented as the Main-side
registry `channelHandoff.row1524.ts` on the `/link` substrate above. The
channels-UI handoff action is not wired yet.

## Additional platform coverage boundary

Telegram, Slack, Discord, Microsoft Teams, WeChat and Feishu are implemented in the shared
platform schema, Settings, storage and connector factory. WhatsApp and Signal are not currently supported. Teams
uses the loopback-only listener with a user-managed forwarder described under "Connectors"; the
same design could serve WhatsApp's webhook later but has not been reviewed for it.

The WhatsApp Business Cloud API delivers incoming messages to a configured webhook and requires a
publicly accessible HTTPS callback in Meta's [Cloud API webhook setup guidance](https://whatsapp.github.io/WhatsApp-Nodejs-SDK/receivingMessages/).
That requires a separately reviewed inbound-networking or user-managed forwarding design; the
current connector contract is outbound-only and has no inbound listener or hosted relay.

Signal has no supported connector in Orvlet. The community [`signal-cli`](https://github.com/AsamK/signal-cli)
project describes its interface as unofficial, keeps Signal account cryptographic state locally,
requires ongoing updates as Signal's server changes, and is licensed GPL-3.0. Any future adapter
needs a reviewed user-managed executable, process lifecycle, data location and license boundary;
the CLI must not be bundled or represented as an official Signal API.
