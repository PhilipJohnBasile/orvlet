<!--
SPDX-FileNotice: Orvlet — independent local-first desktop workbench.
Copyright (C) 2026 Philip John Basile. All rights reserved.
Original Orvlet work; use subject to the project terms in LICENSE. Patent rights claimed.
-->

# Bot rooms: an in-app messenger for the owner and named bots

> **Status:** each section states whether it is implemented. A section marked "designed" does not
> exist yet; do not cite it as evidence that a feature ships.

## Goal

Switch (filed in `docs/parity-workstreams/receipts/switch-research-20261027/`) puts named AI
teammates into chat rooms. By owner direction Orvlet builds that messenger **inside the app** for
its own bots instead of bridging to Slack or Teams: the owner and named bots (name, avatar, role)
share rooms, the owner `@address`es a bot to give it work, bots reply in the room, and bots can
address each other so work moves between them in the open. Everything is local: rooms live in the
project's team log (`specs/agent-teams.md`), bots are main-agent profiles
(`specs/agent-profiles.md`), and a bot session is an ordinary task running that profile. No
account, relay or telemetry is involved, and nothing here widens any tool permission.

## Concepts

- **Bot.** A main-agent profile used as a standing teammate: built-in (`reviewer`, `planner`,
  `orchestrator`, `dot`) or `custom:<name>` from a Markdown profile. Its **teammate name** on the
  team log is the profile name (`custom:` dropped), which must satisfy the team-name rules
  (letters, digits, `.`, `_`, `-`, at most 64). Its **role line** is the profile `description`.
  An optional frontmatter field **`avatar`** (a short string, at most 8 characters — an emoji or
  initials, edited in the Settings profile form) labels it in the roster, the transcript and the
  invite lists; absent, the UI shows initials from the name. Avatars are tinted by the profile
  `color`; built-in bots carry fixed colors, and a profile with no color gets a stable hash of
  its name, so every bot is visually distinct (`specs/agent-profiles.md`). The profile's own
  rules are unchanged: it only restricts, never approves or widens.
- **Room.** A named conversation in one workspace, stored as events in that workspace's team log
  (the same append-only `board.jsonl`, folded by `packages/shared/src/team-board.ts`). A room has
  an id, a **slug** (its channel is `#<slug>`, same charset as team channels), a title, optional
  **instructions** every member bot is briefed with, **members** (bot profile ids, each with an
  optional per-room **alias**), and an archived flag. Room messages are ordinary channel
  messages (`message.posted` on `#<slug>`), so bots read and post with the existing `TeamChannel`
  tool and all team-log rules (untrusted agent text, limits, cursors) apply unchanged.
- **Bot session.** A task in the room's workspace running the bot's profile. Membership is not
  presence: the roster shows **not running** until a session exists. The rooms service records
  the session's task id in the fold (`room.session`), so presence survives restart; a recorded
  task that no longer exists reads as not running. One bot may have one session per room.

## Events (team log, version 1 envelope)

`room.created {room}`, `room.renamed {roomId, title}`, `room.instructions {roomId, instructions}`,
`room.member {roomId, profileId, alias?}`, `room.memberRemoved {roomId, profileId}`,
`room.document {roomId, document}`, `room.documentRemoved {roomId, documentId}`,
`room.reference {roomId, reference}`, `room.referenceRemoved {roomId, referenceId}`,
`room.session {roomId, profileId, taskId | null}`, `room.archived {roomId}`. Room state is the
pure fold (`rooms`, `roomIndex` on `TeamBoardState`); room events from an actor other than `user`
are refused (`invalid`) — only the desktop (through the rooms service) creates or changes rooms;
bots participate by posting messages, never by rewriting the room. A room event for an unknown or
archived room (except `room.created`) is refused. Limits: title 200 characters, instructions
4,000, at most 32 members per room and 100 rooms per workspace (`room_limit`); a member's alias
must be a team name and unique in the room, and a slug unique among non-archived rooms
(`duplicate_room`).

## Addressing and routing — implemented (slice 1a)

- **Mention grammar** (after Switch): `@name` or `@alias`, case-insensitive, the name taken
  exactly; a trailing `,` or `:` still addresses; a trailing `.` is part of the name, so it
  addresses a different (or no) bot; mentions inside backticks still count; the longest matching
  member name wins, so `@release-helper-2` never reaches `release-helper`. Only room members can
  be addressed; a sender never addresses itself.
- **Routing** is a pure decision over the fold: the members a message addresses, in first-mention
  order, de-duplicated. An owner message with no mention is a **follow-up** to the last bot
  addressed in the room, if any; in a room with exactly one bot member it always reaches that bot
  (the one-to-one case). A message with mentions that name no member reaches nobody and is just
  transcript.
- **Bot-to-bot.** A bot's room post that mentions another member routes identically. A cascade is
  bounded: at most **8 bot deliveries** may follow from one owner message; beyond that the
  service posts one system line (actor `orvlet-rooms`) saying the chain stopped and delivers no
  more until the owner speaks again. Every hop is a visible room message; there is no silent
  bot-to-bot channel. The service notices bot posts when a bot task's turn ends and re-folds the
  log; cascade state is in memory, so after a restart a chain resumes only when the owner posts
  again.

## Attribution by session — implemented (2026-10-28)

A bot posts with TeamChannel and labels itself with `as`; a bot that omits it is labelled `lead`
(observed live with Flint). The label is the bot's claim, but the team log records the writing
session with every event, and the fold keeps it on each message (`TeamMessage.session`). The
rooms service therefore shows a post written by a member's recorded bot session (`room.session`)
as that member, whatever its label, and uses the same attribution for bot-to-bot hand-offs and
for "did this bot answer". The owner (`user`) and the rooms service (`orvlet-rooms`) keep their
names; a post from a session no member owns keeps its own label.

## Per-bot access — implemented (row 2347)

The owner decides which rooms a bot belongs to (membership) and what it may use is decided by the
bot's profile; the room adds nothing.

- **Membership is the room access (enforced at read/attribution time).** The team log is
  append-only and any session can write to any channel with `TeamChannel`, so a stranger's post on a
  room channel cannot be prevented at write time without widening or changing the tool. Instead
  `packages/services/src/team/teamRoomAccess.ts` ignores it: a post on a room channel counts only
  if it is from `user`, from `orvlet-rooms`, from a current member's recorded session
  (`room.session`), or labelled with a current member's name or alias. Anything else is never shown
  in the room view, never attributed to a member, never routed or replayed into a bot prompt, and
  never counts as "the bot answered". The log still holds it.
- **Tools, permission mode and workspace scope are owned by the bot's profile**
  (`specs/agent-profiles.md`: `tools`, `disallowedTools`, `defaultPermissionMode`, `model`). The
  room does not carry a per-room tool list and changes no permission at runtime ("a room grants
  nothing"). The roster row shows the effective access read from the profile (tools allowlist or
  "All tools", hidden tools, default permission mode, model) and "Also in: #room, …" from the
  project's rooms snapshot.
- **Limits.** A label equal to a member name is accepted even without a matching session (a
  member's session is recorded only once delivery starts), so a stranger that guesses a member's
  name can still appear as that member; the log records no stronger writer identity for it. A
  removed member's earlier posts disappear from the view (they no longer match a member). A bot
  can still read another channel's log by passing it to `TeamChannel`; read access to the team log
  is not narrowed here. The workspace is the room's own workspace; per-room workspace scopes are
  not designed.

## Delivery and replies — implemented (slice 1b, `ITeamRoomsService`)

The Local Host's rooms service owns delivery (Main never routes task input; the agent runtime is
never the router). For each addressed bot it ensures the bot session — a live recorded task, else
`createTask` with the bot's `agentProfile` in the room's workspace (identity
`workspaceIdentity?.trim() || workspacePath`, never a path match) — records `room.session`, then
`sendPrompt` as a headless Host-driven turn (`clientMode: "desktop-continuous"`, like recipes
and task loops) with: the room instructions, a bounded recent transcript with other participants'
text wrapped as untrusted (`wrapTeamAgentText`), and the addressed message, ending with the
instruction to answer in the room by publishing to `#<slug>` with `TeamChannel` as its teammate
name. The bot's tool calls keep their own approvals in its task; a room grants nothing. A bot
that cannot start (profile refused, e.g. the bot is off) gets one system line in the room saying
so. A bot whose turn then ends **without answering** in the room is covered by "Replies reach the
room" below, so a room never goes silently unanswered. Owner messages are appended by the service
as actor `user` before delivery, so the transcript order is the log order even when delivery fails.

**Bot sessions are named.** When the service creates a bot's session, it names the task
`<bot> · #<room>` (for example `rev · #shop-live`, the alias when the member has one) right after
the first prompt is admitted — that is when a deferred task is first persisted — through the task
service's `renameTask`, which marks the title as the owner's so automatic titling keeps it. A
session created before this naming still carries the automatic title taken from its first room
prompt (`You are coder, a bot in the room …`); unless the owner renamed it, it gets the name at its
next delivery. A task the owner named is never renamed. A rename that fails leaves the title as it
was and is logged; delivery is unaffected.

## Desktop — implemented (slice 1c), Work chat surface (slice 1d)

Bot rooms are the owner's **work chat** (Slack/Teams-shaped, local only), not part of the debate
**Rooms** of `specs/model-rooms.md`, which stay a separate feature. Two surfaces read the same
rooms through the one Local Host rooms service; the service and the team log stay the single
owner of room state, and every surface holds only the last snapshot it read:

- **Work chat in the right side pane (slice 1g, supersedes the slice 1d left-sidebar
  section).** Work chat is an ordinary side pane tab kind (`work-chat`,
  `specs/side-pane-layout.md`), docked on the right by default like every side pane, so the
  room sits beside the work instead of replacing it: channel switcher, transcript and composer
  in one column, with bots and shared context one tab away, and an expand action to the
  full-page view. The workspace header mounts `WorkspaceWorkChatToggleButton` (and carries the
  entry into the narrow-width **More** menu), carrying an attention dot and descriptive accessible
  label when any channel's latest message (a bot's or a system line) is newer than the owner's
  last read or a room has a pending tool approval; the command palette toggles it too. The tab is
  hidden when the Host does not serve rooms or the active workspace is not a local project. Read marks work as in slice 1d.
- **Work chat main view.** A full-page view beside Chat (like the Agents page): a channels
  column (channel list and the create-channel form), then the room — plain-text transcript
  (owner and bot messages with avatars, system lines centered), a composer whose `@` completes
  member names and aliases, and the roster (member bots with avatar, `@name` and live status
  joined from the window's task entries, plus Open session). Creating a channel picks members
  from the main-agent profile list (built-in and Markdown profiles); creating a bot is the
  existing profile machinery in Settings. A profile may declare a short `avatar` frontmatter
  glyph (at most 8 characters) shown in place of initials. Refusals are shown verbatim; a post
  reports the bots it was actually delivered to. The View menu and the command palette open it
  too (**Open Work Chat**).
- **Agents.** The compact **Bot rooms** section beside the Team board remains as a
  secondary surface over the same service (project picker, room chips, same room view).

The room view itself (slice 1g): a quiet header (channel name, who's here, one settings
disclosure holding rename/brief/archive — no admin forms in the reading path), a transcript
that owns the scroll (consecutive messages from one sender within five minutes group under one
header; it stays pinned to the newest message while the owner is at the bottom), a live
"Working on it" row in the thread of each bot whose session is running ("Threads" below), and one
bordered composer box. Bots and shared context live in the right rail (full view) or the pane's second tab, never
between the owner and the conversation. It reads as a conversation, not a log table: the
transcript anchors to the bottom above the composer, days are separated by dividers (Today,
Yesterday, or the date), the working line carries typing dots, and in the Modern style (like
Teams, Skype and MSN) messages sit in bubbles — the owner's on the right, each bot's on the
left in its identity tint; the log-era styles keep their plain lines.

Read marks are renderer presentation state only: the Work chat main view is the single writer of
local-storage key `orvlet.workChat.lastRead.v1` (a map from workspace identity + room id to the
latest message time the owner has seen there); the sidebar only reads it. Opening a channel in
the main view marks it read. Nothing about read marks enters the team log or leaves the Mac.

## Chat styles — implemented (slice 1e)

The owner dresses Work chat in the chat era they like. A **Chat style** picker — in the full view
header and, compact, in the side pane's room bar — reskins that surface only: app chrome, the
sidebar and every other view keep the app theme (`DESIGN.md`), and bots, routing and the
transcript data are untouched. Styles: **Modern** (the 2001-aligned default, following the app
theme), **Slack**, **Discord**, **Teams**, **Skype**, **MSN
Messenger**, **AIM**, **AOL Chat Rooms** and **Terminal**. Each is an original CSS skin
(palette, font stack, message geometry — bubbles or log lines, avatar shape) evoking the era:
no logos, no copied assets, no downloaded fonts. The choice is renderer presentation state in
local storage (`orvlet.workChat.theme.v1`), parsed strictly against the known ids; a missing or
unknown value reads as the default (Modern). A stored choice is never rewritten by an upgrade.
Function must not depend on the skin: @mention completion, delivery notes, roster actions and
approvals behave identically in every style, and keyboard focus stays visible.

### Thread look — implemented (2026-10-28, owner direction "match the video")

The owner's tutorial recording shows Work chat as a Slack-style thread, and the first pane build
read as generic app chrome. The 2026-11-06 2001 alignment makes **Modern** the default so Work
chat follows the shell; Slack remains one click away.

- **Default style Modern**: the app's warm stone / charcoal surfaces, bubble geometry and
  app-token rails. **Slack** remains available: a white thread surface in the dark app,
  flush-left rows, 36px rounded-square avatars, bold names, a **BOT** badge, and a bordered day
  chip. Bubble styles (Modern, Teams, Skype, MSN) keep owner-right/bots-left.
- **Message text** renders a safe chat subset of Markdown (`RoomMessageBody`): paragraphs with
  line breaks, `- `/`* ` lists, fenced code blocks, `inline code`, `**bold**`, and `@name`
  highlighted when it names a room member. Bot text is untrusted: it renders as escaped text;
  links, images and raw HTML are not interpreted.
- **System lines** are folded ("Reads like the video" below); what remains is one quiet line
  each, truncated with the full text on hover, so a busy turn does not flood the thread.
- **Side pane**: one header row — the channel select, new channel, the room's bot avatars with
  their count (click: People and context, with "Back to chat" to return), and one ⋯ menu holding
  Room settings, People and context, Set up the manager bot (until a `#manager` room exists),
  Open full view and the Chat style choices. Title, bot count and brief live in the full view
  header and the settings/context surfaces; the thread gets the rest of the height.
- **Approval card** (slice 1h) reads like a chat permission prompt: bot name and BOT badge,
  "Permission needed · <tool>", the reason, the command, and the request's options ordered
  allow-once (green), standing allows (outlined), refusals (red).

## Threads — implemented (2026-10-28, owner direction "it's not like what we showed you")

The video works in threads: the owner's message gives the work, and the bot's status, its
permission prompts, its replies and the next bot's review all appear under that message. Rooms do
the same.

- **What starts a thread.** An owner message posted in the channel is the root of its own thread.
  Everything the work it starts produces lives there: each delivery's briefed-with line, the
  bot's posts, its answered approvals, failure lines, auto-posted replies, bot-to-bot hand-offs
  and the cascade stop line. A command's answer sits directly under the command — in the channel
  or in the thread it was typed in. A scheduled run's work lives in a thread under its
  `Scheduled (every …)` line.
- **On the log.** `message.posted` takes an optional `thread`: the id of the message it replies
  to. A reply to a reply joins the same root; a root that is not in the channel leaves the
  message top-level rather than losing it. Owner replies and the service's own lines carry
  `thread` explicitly. A bot's TeamChannel posts do not; they are filed under the thread of the
  bot's latest delivery, read from the briefed-with line the service writes at each delivery
  before the turn starts (`roomThreads` in `packages/shared/src/team-room-threads.ts`). A delivery
  outside any thread ends that filing.
- **Who an untagged message reaches** (after Switch's follow-up rule). An `@`-mention always wins.
  Without one, an owner reply in a thread goes to the bot that last spoke, was last tagged or was
  last handed the work in that thread (so after coder hands off to rev, a reply reaches rev even
  before rev has posted); an owner message in the channel goes to the bot last addressed among top-level
  messages, but only within five minutes of that bot's last activity in the room
  (`CHANNEL_FOLLOW_UP_MS`, its last post or delivery). Otherwise it reaches nobody and the composer
  says so.
- **What a bot reads.** A delivery is briefed with the room's instructions, shared materials and
  roles as before, but its message history is the thread it works in — the thread's first message
  and its replies, at most the last 20, always keeping the first message — not the whole room's
  tail, so a busy room does not fill every prompt with other threads. While the thread is new (no
  reply yet), the delivery also reads the last 5 top-level channel messages before it, for context.
  The rooms service's own briefed-with lines are bookkeeping and are left out of the history. The
  briefed-with line says which: `… the room brief, this thread (6 messages).` or `… the room brief,
  the last 3 channel messages.`
- **The view.** Each message view carries `thread` when it is a reply; each member carries the
  thread of its latest delivery; each manager plan carries the thread it was posted in. The
  message tail is the last 200 messages plus the root of any thread the tail reaches into, so a
  thread never shows without its first message. `postRoomMessage` takes `threadId` and returns
  the posted message's id and its `thread` (absent for a top-level command).
- **Desktop.** The channel shows top-level messages. A message that started a thread carries a
  chip: the avatars of the two latest repliers, `N replies`, and what is happening there now —
  `rev is working…` (pulsing dot), `rev needs your OK` (warning colour), or `Last reply 3m ago`.
  The chip, or Reply in thread on a message's hover toolbar, opens the thread. Posting a message
  that reached a bot opens its thread at once, so the owner watches the bot work. The thread view
  has a `Thread · #slug` header with Back, the first message, a replies divider, the replies, a
  live row for each bot working in this thread, then this thread's permission cards and manager
  plans; the composer replies in the thread (`Reply in thread…`). While a request waits in a
  thread, the channel shows `rev needs your OK in a thread — Open` above the composer. The open
  thread resets when the room changes and falls back to the channel when its first message leaves
  the snapshot.

### Reads like the video — implemented (2026-10-28)

The rooms service's bookkeeping lines stay on the log (usage, attribution and hand-offs read
them) but the thread shows them the way a chat would (`transcriptModel.ts`):

- **Briefed-with lines** become a small caption on that bot's next reply or on its live row —
  `Read the room brief, Pricing rules, the last 12 messages` — so the context each answer used is
  visible exactly where the answer is.
- **The live row**: the bot's avatar, name and BOT badge, the time since its delivery counting
  up, its briefing caption and live progress at the end of its thread while its session runs —
  showing the bot's active step (such as `Thinking` or the current tool title) and streaming
  partial assistant text (rendered safely as untrusted chat Markdown via `RoomMessageBody`) as
  soon as chunks arrive, falling back to `Working on it` with typing dots before the first step or
  text chunk arrives. A bot waiting on a permission shows its card instead.
- **Answered approvals** collapse into one quiet line per run — `You answered rev: Allow once —
  npm test`, or `You answered 3 requests from rev` with each answer on hover.
- **A hand-off** is a thin divider: `coder handed this to rev` (or `You handed this to rev`).
- **A scheduled run** is a small note, `Scheduled run for @coder`, with the prompt on hover.
- **Plan decisions** read `You approved the manager's plan` / `You declined the manager's plan`.
- **No delivery note.** The composer no longer says "Delivered to X" — the thread opening with the
  bot's live row says it. A post that reached no bot says so and suggests `@`.

## Shared context: documents and references — implemented (slice 1f)

After Switch's room documents and references (deep dive, `docs/official/using/shared-context.md`
in `sandbox-quantum/switch` @186613f): **shared context is everything the room holds**, briefed
to every bot the same way, so it is said once instead of repeated per bot per day.

- **Document.** Knowledge the room holds: `name`, optional `description`, optional
  `instructions` (what a bot should *do* about it — the difference between reference material
  and a room that behaves a way) and `content`. Documents are owner-authored (only the `user`
  actor writes them, like every room event), so they brief bots like room instructions, never
  wrapped as untrusted agent text. At most 16 per room; name 120, description 500, instructions
  2,000, content 20,000 characters.
- **Reference.** Something the room points at: `label`, `target` (a path in the workspace or a
  URL) and optional `instructions` for using it. The room does not copy the target; a bot opens
  it with its own tools under its own approvals. At most 32 per room; label 200, target 2,000,
  instructions 1,000 characters. References are per-room records in this slice; a workspace-wide
  register-once/attach-anywhere registry is a later step, not claimed here.
- **Delivery.** The prompt a bot receives gains a Shared context section after the room
  instructions: each document with its instructions and content (each content clipped at 4,000
  characters and the whole section at 12,000, marked when clipped), then each reference with
  its target and instructions. Context stops at the room edge, as in Switch: another room's
  documents never reach this room's bots.
- **Surface.** The room view's **Shared context** section lists documents (expandable) and
  references, with add/edit/remove forms. Writes go through the rooms service; refusals are
  shown verbatim like every room change.

## Approvals answered in the room — implemented (slice 1h, row 2343)

A bot working on a room message runs tools in its own task, and a tool that needs permission
waits there. Before this slice the owner had to notice and open that task; the room went quiet.
Now the room shows the wait and the owner answers it in place.

- **What is shown.** While a bot's room turn is live (the service prompted it and its turn has
  not ended), the rooms service reads that task's snapshot and lists its pending permission
  requests on the room view (`approvals`): bot, tool, the request's reason, risk level, a
  clipped preview of the tool input (at most 600 characters) and the request's own options with
  their own labels. The card shows the exact command the owner approves; a leading `cd … &&` is
  dimmed so the command itself stands out, never removed. Only turns this service started are
  read, so idle bot tasks are never
  loaded by the 3-second poll. AskUserQuestion-style questions are not mirrored; the bot's task
  still holds them (the roster's open-task action reaches it).
- **Answering.** `answerRoomApproval` takes the room, task, request and one of the request's
  option ids. The service re-reads the task, refuses a request that is no longer pending (for
  example already answered in the task view: "That request was already answered or has
  ended."), and otherwise forwards exactly that option and its response through the task
  service's `respondPermission` — the same path the task view uses. It then posts one system
  line (actor `orvlet-rooms`) recording who answered what, for example
  `You chose "Allow once" for reviewer: Bash — npm test`, so the transcript keeps the decision.
  The line is short: the first line of the input, without the leading `cd <project> &&` that
  bot shell calls repeat, clipped to 72 characters; the card showed the full input.
- **What it does not do.** A room grants nothing: there is no auto-approval, no room-wide
  standing rule, and no bot can answer another bot's request — only the owner's click answers,
  and only with an option the request itself offered (a "for this session"/"always" option is
  the task's own standing rule, unchanged). Answering in the task view still works; whichever
  answer lands first wins and the other surface sees the request gone.
- **Desktop.** Pending approvals render as cards at the end of the thread the bot works in (the
  channel, for a bot working outside threads), in every chat style: bot avatar and name,
  "Permission needed", tool, reason, input preview, and one button per option (allow-kind options
  primary, reject-kind options destructive). In the channel, that thread's chip reads
  `rev needs your OK` and a bar above the composer opens it ("Threads"). The Work chat header
  toggle shows its dot while any room has a pending approval. The answer line is posted in the
  same thread.

## Acceptance scenario: the review loop (owner tutorial, 2026-10-28)

The owner supplied a screen recording of Switch's own demo as the picture of how Work chat
should work (concepts only — Switch is Apache-2.0 + Commons Clause; no code, assets or copy are
taken). In Orvlet terms, with two bots in one room:

1. Room instructions set the rules: a coder bot does the first pass on bugs (reproduce with a
   failing test, find the root cause, smallest fix); a reviewer bot reviews every fix (root
   cause, completeness, test coverage); nothing is committed until the owner approves in the
   room; keep replies short.
2. The owner posts a bug and `@coder`s it. The roster and typing line show it working; it
   answers in the room with what it reproduced, the test it added, the fix and the test result,
   ending "not committed — ready for @reviewer".
3. The owner (or the coder's hand-off mention) brings in `@reviewer`. When the reviewer's check
   needs a tool permission, the request appears in the room (slice 1h) and the owner answers it
   there.
4. The reviewer reads the room's thread — not a pasted summary — and reports what is right and
   what was missed. The owner asks the coder to apply it; the reviewer re-checks and tells the
   owner it is ready.
5. The owner posts approval; the coder commits (its commit tool permission, if asked, is again
   answered in the room).

Swapping either bot for another profile or model keeps the context, because the context is the
room (instructions, documents, references, transcript), not a private session. This scenario
with real local weights is the Have proof for rows 2337, 2339, 2340, 2342 and 2343.

## Context made visible — implemented (owner direction 2026-10-28, "I don't see how it's keeping context")

The video's point is "switch the agent, keep the context": the context is the room, not a bot's
private session. It was true but invisible (it lived under the Bots & context tab), so:

- **Briefed-with line.** Every delivery to a bot posts one system line in its thread saying what
  that bot was briefed with — `coder was briefed with: the room brief, Pricing rules, the last 12
  messages.` — from the same inputs as the prompt (`briefingSummary`, `composeRoomPrompt`). A
  hand-off reads `coder handed this to checker. checker was briefed with: …`.
  The thread shows it as a caption on the bot's reply ("Reads like the video").
- **People and context** (the rail in the full view, the avatars or ⋯ menu in the side pane)
  lists what every bot gets: the brief, each document (name + preview), references, roles with
  holders, schedules, usage and the history rule. The context strip that sat above the Chat tab
  was removed in the threads pass: it pushed the conversation down, and the captions now show the
  same facts where they matter.
- **Pin to context**: a message's hover toolbar has Pin; it saves the message as a room document
  (`Pinned · <sender> <time>`), so every bot is briefed with it from then on. Bots still cannot
  write room documents; only the owner's click pins.

## Roles — implemented (row 2341)

A **role** is job-specific instructions any member can hold. Fold events `room.role` (upsert by
id: name, instructions, holder profile id or none) and `room.roleRemoved`
(`packages/shared/src/team-room-roles.ts`, owner actor only; at most 16 roles; a role name uses
the bot-name charset and may not equal a member's name or alias, nor may a member later take a
role's address). `@role` addresses the holder like a bot address; an unheld role addresses nobody;
removing the holder releases the role. Every bot's prompt lists the roles and who holds them, and
the holder is told which roles it holds with their instructions. The rail's Roles panel adds,
assigns (a select of members) and removes roles; `!list-roles` and `!agents-status` show holders.

## Scheduled room work — implemented (row 2345)

Recurring work can be scheduled in a room: a prompt on a cadence addressed to a bot or role.

- **Events.** `room.schedule` (upsert by id: `everyMinutes` an integer 5..10080, `to` a member
  name/alias or a role name — the mention grammar without `@` —, `prompt` at most 2,000
  characters, `enabled`) and `room.scheduleRemoved`
  (`packages/shared/src/team-room-schedules.ts`; owner actor only; at most 8 per room; `to` must
  address a member or role when the event is written). Persisted in the team log. Every upsert
  restarts the cadence: the first run is one cadence after the event.
- **When it runs.** Only while the project is open in a Local Host window. The rooms service
  starts a 30-second check lazily when `getTeamRooms` or `postRoomMessage` is first called for a
  workspace, plus one check right after. A schedule that came due while the app was closed runs
  at most once on the next open (no catch-up storm). The last run is kept in memory and also read
  back from the log (the system line below), so a restart does not run it again immediately.
- **A run.** One system line (actor `orvlet-rooms`) such as `Scheduled (every 60 min) for
  @coder: <prompt clipped to 200 characters>`, then the prompt is delivered to the target exactly
  like an owner message to that bot (same session, briefing, approvals and cascade cap), worded as
  a scheduled job of the room; the run's work lives in a thread under that line, so a frequent
  schedule does not flood the channel. A target that no longer answers gets one "skipped" system
  line.
  Tool approvals are unchanged; a schedule grants nothing.
- **Surface.** `!schedules` lists them; the rail's Scheduled work panel adds (target select,
  minutes, prompt), enables/disables and removes.
- **Not claimed.** No background run while the app is closed, no cron expressions, no run
  history beyond the transcript lines.

## Room commands — implemented

A message starting with `!` is a command the app answers itself with one system line, posted
directly under the command (in the channel, or in the thread it was typed in); nothing is
delivered to a bot: `!help`, `!agents-status` (members, working / idle / not running, roles held),
`!list-roles`, `!schedules`, `!list-documents`, `!list-references`, `!room-info`, and
`!handoff @bot <note>`, which hands the work to that bot (or a held role) with the room's
instructions, materials and thread already there (the note replaces the message body in its
prompt). Unknown commands answer `Unknown command !x. Try !help.`.

## Hand-offs — implemented as visible hand-offs (row 2344)

A bot's room post that mentions another member is the hand-off; the thread marks it
(`coder handed this to checker. checker was briefed with: …`) and the next bot starts from the
room, not a pasted summary. The owner hands off with `!handoff`. Bounded by the 8-hop cascade cap.

**No courtesy ping-pong** (observed live 2026-10-29: after the owner's approval two bots kept
waking each other with "@coder agreed — thread closed" / "@checker agreed"). The room prompt says
a mention hands work over and wakes that bot, so bots mention another bot only when it must act,
never to agree, thank, acknowledge or sign off; it names the owner as the owner (transcript lines
read `owner:`), who reads the whole thread and is not @mentioned. As a backstop, when the same two
bots have handed work back and forth three times in a row since the owner last posted, the next
hand-off between them is not delivered and the thread says
`coder and checker went back and forth three times; post in the thread to continue.`

## Failed turns say why

A bot turn that fails without answering posts `coder hit an error and did not answer: <reason>`.
The task adapter keeps the turn's last `task_error` text and passes it on the terminal outcome
(clipped to 400 characters, read once); when the outcome carries none, the rooms service falls back
to the task's own last error (`meta.lastError.message`).

## Room templates — implemented (row 2348)

A template is a working setup a room starts from in one step: the brief, bots (profile ids),
roles (with holders among those bots), documents and references — configuration only, never
messages, sessions or anything a bot said. Built-ins: **Bug triage**, **Feature work**, **On-call**.
The owner saves a room's setup from Room settings (**Save as template**), stored in
`<data root>/team/room-templates.json` (atomic write, at most 50, removable through the service);
a corrupt file is an error, not an empty list. The create form's **Start from a template** select
creates the room in one log commit (`room.created`, then documents, roles, references); a refused
event, such as a duplicate room name, is reported and nothing is half-hidden. Service:
`listRoomTemplates`, `createRoomFromTemplate`, `saveRoomAsTemplate`, `removeRoomTemplate`.

## Usage — implemented (row 2349)

The owner can see what each teammate does in a room, from data the app already has; nothing is
estimated. `ITeamRoomsService.getRoomUsage({workspacePath, workspaceIdentity?, roomId})` returns
one entry per member and a room total:

- **Turns** — the number of deliveries to that bot, counted from the room log's
  `<bot> was briefed with: …` system lines (hand-offs included). The log is persistent, so the
  count survives a restart; a bot removed from the room is no longer listed.
- **Last active** — the time of that bot's latest such line.
- **Model / provider** — `meta.model` and `meta.provider` of the bot's task.
- **Time working** — the sum of the task's recorded assistant-turn durations; omitted when the
  snapshot's history is cut, so a partial sum is never shown as a total.
- **Tokens** — the task's cumulative usage record (`getTaskTokenUsage`: input, output and total
  tokens from the local usage database, `specs/model-cost-and-budgets.md`). Omitted when the
  record has no model call (zero tokens) or the Host cannot read it.
- **Context in use** and **cost** — the task's `runtime.contextUsage.used` (the window in use
  now, not a cumulative token count) and `cost` when the task reports one; when the token usage
  record prices every model call, its USD cost fills the cost line instead. A figure the data
  lacks is omitted by the service and shown as "not available" by the **Usage** section of the
  rail (Bots & context tab, `RoomUsagePanel`). The report is read on demand when the room or its
  transcript changes, writes nothing and leaves the Mac nowhere.
- **Total** — turns summed, latest activity, time working only when every active member has it,
  and tokens summed over the members whose usage record reported them.

## Replies reach the room — implemented (replaces "Silent turns", 2026-10-28)

A bot's turn can end without the bot publishing to the room: it failed (the line carries the reason,
above) or it finished but answered plainly in its own task instead of using TeamChannel — observed
live with Flint and other local models. The earlier design showed such a reply as a system line
quoting it; in use that read as the app talking instead of the bot, and the owner asked for the
bot's answer in the thread. So when a delivered bot's turn finishes and it posted nothing in the
room since that delivery, the service posts the turn's final assistant reply **as that bot**: under
the bot's name and with the bot's own session recorded on the event, in the delivery's thread.
These are the bot's words written by its own session, so attribution by session holds, the text is
untrusted like any bot post (rendered escaped, wrapped when replayed to other bots), the board's
body limit applies, and its `@mentions` hand off exactly like a TeamChannel post. A turn that
finished with no text gets `coder finished without saying anything.`; a failed turn keeps its
reason line; stopped or interrupted turns say nothing.

## Manager bot — implemented (row 2346)

A built-in assistant the owner talks to in plain language. It **proposes**; the owner decides. A
bot never changes rooms, members or profiles itself — room events stay owner-only (the fold refuses
any other actor) — so the manager's power is exactly the owner's Approve click.

- **Setup.** Work chat offers **Set up manager** when the project has no manager room. It creates
  the bot profile `manager` (user scope, through the same `ISubagentsService.createAgent` path the
  Settings form uses; no model pinned, so it runs on the owner's default model; editable and
  deletable in Settings like any profile; its only tool is `TeamChannel`, named explicitly so a
  Compact prompt keeps it) and a room `#manager` with it as the only member and a
  brief describing its job. Running setup again reuses an existing profile and room.
- **Briefing.** Every delivery to the manager adds a *workspace directory* to its prompt: the
  bots it can use (built-ins and the owner's profiles: id, name, description) and the rooms that
  exist (slug, title, members, brief). That is how it "brings in the right members and context".
- **Plans.** The manager answers in its room with TeamChannel and, when it wants changes, ends the
  post with one fenced block ```` ```orvlet-room-plan ```` holding JSON
  `{ "summary": "...", "actions": [...] }` (bots may be named by id or by name — `coder` and
  `custom:coder` both resolve; an unknown bot refuses that action), at most 12 actions of: `createRoom {slug, title,
  instructions?, members?: [profileId]}`, `addMember {room, profileId, alias?}`,
  `addDocument {room, name, content}`, `createBot {name, description, instructions, avatar?}`
  (a user-scope profile; never a model, tool list or permission — those stay the owner's to set
  in Settings), and `routeMessage {room, message}` (posts the message into that room **as the
  owner**, so it is delivered like any owner message). A plan is validated as a whole; an invalid
  plan shows its error and cannot be approved. Only posts attributed to the manager member are read
  as plans; the block is untrusted bot text until approved.
- **Card.** A pending plan renders as a card under the manager's message: the summary, one line
  per action, **Approve plan** and **Decline**. Approve applies the actions in order as the owner
  and stops at the first refusal (for example a duplicate room name), recording what was applied;
  Decline applies nothing. Either decision posts one system line
  (`Plan approved: created #x, added coder to #x, routed a message to #x.` /
  `Plan declined.`), and the decision is read back from that line, so a plan is answered once,
  across restarts.

## Later sections (filed, not designed here yet)

A workspace-wide reference registry and optional
bridges to external chat apps (each needs owner-supplied platform credentials). See the Switch
rows in the parity ledger (v626).

## Verification

- Usage (row 2349): `packages/services/test/teamRoomUsage.test.ts` (log-derived turns, restart,
  cumulative tokens and priced cost from the usage port, omitted figures) and
  `packages/ui/test/roomUsagePanel.test.ts` (panel DOM: token row, room total, "not available").
  Real app (2026-10-30): `tests/fixtures/room-usage-tokens-real-app.row2349.mjs` drives one room
  turn and reads `Tokens 15 (10 in, 5 out)` and `Room total: 1 turn · time working 0s · 15 tokens`.
- `tests/team-rooms.test.ts`: the room fold (create/rename/instructions/members/alias uniqueness/
  session/archived, non-`user` actors refused, limits, unknown-room refusals, duplicates applied
  once) and the mention parser/router (the Switch addressing table, follow-ups, one-bot rooms,
  self-mentions, non-members, cascade inputs).
- `packages/services/test/teamRoomsService.test.ts`: delivery into bot sessions against a fake
  task port (the log and fold are real).
- `packages/ui/test/agentManagerTeamRooms.test.ts`: the panel against the real service —
  transcript, avatars, mention completion, delivery note, joined task status, room creation;
  plus the Work chat channel model (order, archived handling, read-mark parsing and emphasis).
- `packages/ui/test/workChatView.test.ts`: the page and side-pane layouts against the real
  service — channel navigation, opening a requested channel, the pane's channel select and
  Bots & context tab; message grouping and presence tones in the model cases of
  `agentManagerTeamRooms.test.ts`.
- `packages/ui/test/workChatThemes.test.ts`: the chat-style registry (every style complete,
  strict parsing of the stored choice, Modern default) and the picker applying and persisting a
  style; `packages/ui/test/roomMessageBody.test.ts`: the Markdown subset (blocks, inline tokens,
  member-only mentions, nothing interpreted as HTML or links).
- Slice 1f: the document/reference fold cases in `tests/team-rooms.test.ts`, delivery with
  shared context (and its clipping) in `packages/services/test/teamRoomsService.test.ts`, and
  adding a document in the panel reaching the delivered prompt in
  `packages/ui/test/agentManagerTeamRooms.test.ts`.
- Slice 1h: pending-approval listing, answering, stale refusal and the recorded system line in
  `packages/services/test/teamRoomsService.test.ts` (fake task port with pending requests); the
  approval card rendering and answering in `packages/ui/test/agentManagerTeamRooms.test.ts`.
- Row 2345: `tests/team-room-schedules.test.ts` (fold), `packages/services/test/teamRoomSchedules.test.ts`
  (fake clock and timers: due run, missed-tick-once, restart without double run, disabled,
  `!schedules`) and `packages/ui/test/roomSchedulesPanel.test.ts` (panel flow).
- Real app (slice 1h): a bot in a room asks for a tool permission during a room turn; the card
  appears in the Work chat pane; answering it there lets the bot continue, and the system line
  records the answer.
- Real app (row 2338, 2026-10-30): `tests/fixtures/bot-avatar-room-real-app.row2338.mjs` sets a
  bot profile's avatar through the Settings Subagents form, invites it into a room under a shorter
  alias, and the pane's roster shows the alias, `@name` and the tinted avatar glyph.
- Real app (slice 1b/1c): create a room with two local-model bots, address one, watch it answer
  in the room, have it address the other, and watch the second answer — all in the desktop app.
- Real app (slice 1d): the Work chat section is visible in the sidebar with the project's
  channels; selecting one opens the Work chat main view at that channel.

## Files in a room (row 2340)

A text file can be **saved to the room** (Shared context -> Save a file: becomes a shared document named after the file, up to
20,000 characters, briefed to every bot) or **attached to one request** (composer -> Attach: the file's text is inserted into the
message as `[Attached file: name] ... [End of name]`, bounded by the 8,000-character message). Binary (NUL) and over-long files
are refused with a reason. The file is read in the window; the room does not keep the original path. Code:
`packages/ui/src/work-chat/roomFileAttach.ts`, `RoomContextPanel.tsx`, `RoomComposer.tsx`. Tests:
`packages/ui/test/roomFileAttach.row2340.test.ts`; real app: `tests/fixtures/room-files-real-app.row2340.mjs`.

## Per-room tool and workspace limits (row 2347, extends "Per-bot access")

The owner can limit what a bot may use **in one room**. Roster row -> Limit tools: a list of tool names (or the "Read-only here"
preset: Read, Grep, Glob). The limit is stored on the member (`room.member` event, `tools`), shown on the roster ("Limited in
this room to: ..."), and applied when the room starts that bot's session: the rooms service passes it as the session's
`toolAllowlist` (with `TeamChannel`, so the bot can still answer). The runtime intersects it with the profile's own tools
(`applyMainAgentProfileToolLists`), so a room limit only ever narrows; it never grants a tool the profile lacks. Changing the limit
starts a new session (the old task keeps the tools it started with); an unchanged limit keeps the session. A read-only list is the
room's **workspace scope** for writes: the bot cannot change the project from that room.
A room channel is read or followed through `TeamChannel` only by its members: a session recorded as a member of any room keeps to its
own rooms whatever `as` name it declares, and a caller that is not a recorded bot session must declare a member's name (the lead and
`user` are the owner's own agent and stay allowed). Rejection reason `not_a_room_member`.
Limits: path-level workspace scopes (one bot sees folder X in room A and Y in room B) are not designed; a post label can still be
guessed (see "Per-bot access"). Tests: `tests/team-rooms.test.ts` (limit folds, resets the session once, clears, refuses bad names),
`apps/orvlet-cli/packages/core/test/team-tools.test.ts` (cross-room reads). Real app: `tests/fixtures/room-tool-scope-real-app.row2347.mjs`
(a real bot's Write is blocked by the limit and allowed after clearing) and `tests/fixtures/room-cross-read-real-app.row2347.mjs`
(the real TeamChannel refuses a bot's read of a room it does not belong to with `not_a_room_member`).

## Coordinator inbox notes for agent teams (row 2832)

The owner (or a coordinator bot acting through the owner's room controls) steers many bots without messaging each one: every room
bot has an **inbox note** and shares the room's **team brief** (instructions and documents). Both are re-read before every task.
- **Note.** Roster -> Inbox note: free text up to 2,000 characters on the member (`room.member` event, `inbox`). The member's
  `inbox.version` counts edits (an identical text keeps its version; empty clears the note). The room's `briefVersion` counts edits of
  the brief (instructions and documents).
- **Next task.** Every delivery's prompt carries the current note and both versions ("Inbox note for you ... version N ... brief
  version M"); a bot does not need to be messaged for the change to reach it, and the change applies on its next task, not mid-task.
- **Read.** When a delivery starts, the rooms service records what the bot read (`room.inboxRead`: inbox and brief versions).
- **Acknowledge.** When the note or brief is new to the bot, the prompt asks it to begin its TeamChannel post in the room with `Inbox applied: <what
  changed>`; that line (500 characters) is stored on the member's read record and shown on the roster.
- **Roster.** "Inbox note vN: read (latest)" with "applied: ..." once acknowledged; "not read yet" or "last read vK, not yet the latest"
  after an edit. `data-read="latest|stale"`.
Limits: the acknowledgement is the bot's own words, not a proof it applied the note; a note never widens permissions (it is prompt text).
Tests: `tests/team-rooms.test.ts` (versions, read, ack, stale, clear), `packages/services/test/teamRoomInboxPrompt.row2832.test.ts`
(prompt); real app: `tests/fixtures/room-inbox-notes-real-app.row2832.mjs`.

## Keyboard-first `@` completion and workspace `@file` mentions — implemented (Council Round 2, Tier 2 #8)

The room composer (`packages/ui/src/work-chat/RoomComposer.tsx`) supports keyboard-first `@`
completion for both room bots/agents and project workspace files without accidentally sending an
unfinished message:

- **Trigger and token grammar.** `@` opens a completion token at word start (email-like `a@b`
  never triggers). Token characters include bot/role address characters plus `/` so paths such as
  `@packages/ui/Room` complete continuously.
- **Unified candidate menu.** While the `@` menu is open, matching room members (name or alias)
  appear first, followed by matching workspace files queried through the existing Local Host
  `IFileService.searchWorkspaceFiles` contract scoped by `rootPath: workspacePath` and canonical
  workspace identity `workspaceIdentity?.trim() || workspacePath` so two workspaces sharing a
  filesystem path never mix file candidates. Results reset immediately when the workspace identity
  changes and stale in-flight searches are discarded.
- **Keyboard navigation.** While the suggestion menu is open with at least one candidate:
  - `ArrowDown` and `ArrowUp` move the active highlight through bots and workspace files (wrapping
    at list ends) and update `aria-activedescendant`.
  - `Tab` or `Enter` (when not composing IME input) inserts the highlighted mention at the `@`
    token, appends a trailing space, moves the caret past it, and **does not submit the message**.
  - `Escape` dismisses the menu for the current `@` token; pressing plain `Enter` once the menu is
    closed submits the message as before (`Shift+Enter` still inserts a newline).
- **Workspace `@file` insertion and routing safety.** Selecting a workspace file inserts
  `@<relativePath> ` (trailing `/` for directories; quoted `@"<relativePath>" ` when the path
  contains whitespace). `parseRoomMentions` (`packages/shared/src/team-room-routing.ts`) skips
  tokens immediately followed by `/` so a file path such as `@src/app.ts` never accidentally wakes
  a bot whose name matches a directory segment. Bots inspect mentioned workspace files with their
  own tools under their normal approvals; mentioning a file grants no permission and never auto-reads
  unapproved files.
- **Attachment fallback.** The file-picker (`Attach`) and drag-and-drop inline text attachment
  fallback (`roomFileAttach.ts`, bounded by 8,000 characters) remain intact alongside `@file`
  mentions.

## Live push and streaming transcript updates — implemented (Council Round 2, Tier 2 #8)

Work chat replaces blind 3-second polling as its primary update mechanism with Local Host push and
live streaming subscriptions, matching the continuous delivery boundary of `Rooms`
(`specs/model-rooms.md`) while keeping the Local Host rooms service and append-only `board.jsonl`
as the single state owner:

- **Ownership and delivery boundary.** Local Host's `ITeamRoomsService` owns every room snapshot,
  delivery and live turn projection. Renderers (`useTeamRooms`, `TeamRoomsPanel`, `RoomTranscript`)
  hold only a read-only projection and never write back on event receipt, preventing broadcast
  loops.
- **Service push events (`ITeamRoomsService`).**
  - `onDidChangeTeamRooms: Event<TeamRoomsChangeEvent>` emits `{ workspaceKey, revision, snapshot }`
    (where `workspaceKey = workspaceIdentity?.trim() || workspacePath` and `revision` is a
    monotonic Host counter) whenever rooms change through mutations, delivery briefings, approval
    requests/answers, scheduled runs, bot `TeamChannel` publications, terminal turn outcomes, or
    observed out-of-band appends to `board.jsonl` (via non-persistent, debounced, fingerprint-deduped
    directory watches active only while listeners exist).
  - `onDidStreamTeamRoom: Event<TeamRoomStreamEvent>` emits per-bot turn progress
    `{ workspaceKey, roomId, profileId, taskId, thread?, seq, kind: "delta" | "snapshot" | "step" | "clear", text?, step? }`
    from each delivered bot task's continuous `onDynamicTaskEvent` stream (`deliveryKind:
    "continuous"`, top-level events only, ignoring nested subagent `parentToolUseId` chunks).
    `agent_message_chunk` streams partial reply text (`kind: "delta"`); `agent_thought_chunk`,
    `tool_call`, `tool_call_update` and `permission_request` surface short active-step labels
    (`kind: "step"`) without exposing private chain-of-thought text in the transcript. Completing a
    `TeamChannel` tool call or reaching `onDynamicTaskTerminalOutcome` emits `kind: "clear"` and
    pushes a fresh snapshot.
- **Deduplication and stale-event defenses.**
  - Snapshots deduplicate messages by `message.id` (preserving log `seq` order) both at the Host
    view boundary (`teamRoomView.ts`) and defensively in the renderer (`teamRoomsLiveState.ts`).
  - `useTeamRooms` filters push/stream events strictly by canonical `workspaceKey`, drops snapshot
    pushes with `revision < lastAppliedRevision`, and drops stream events with `seq <= lastSeq` for
    the same `taskId` (and stale `clear` events from superseded `taskId`s). Multi-bot threads keep
    independent live stream entries per `(roomId, profileId)` and suppress partial text once an
    identical final message is persisted in scope.
- **Reconnect and focus fallback.** `useTeamRooms` subscribes before its initial `getTeamRooms`
  read and refreshes safely (with in-flight coalescing) on window `focus`, `online`, and
  `visibilitychange` to `visible` so missed events across sleep, tab switches or Host reconnects
  recover cleanly without a blind 3-second polling timer.
