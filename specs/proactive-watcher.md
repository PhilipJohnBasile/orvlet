# Proactive watcher with a morning brief (row 1757)

## Goal

The user can turn on **one** proactive watcher. It checks the connected sources the user chose on
the user's interval (six hours by default), and at most once a day sends **one morning brief** of
the items that need attention under the user's own topics. It never sends a message when nothing
needs attention, and it never performs an action itself: the brief names the exact action and waits
for approval before anything is sent, paid, signed or deleted.

This extends the existing local proactive owners (`specs/dots.md` research and
`specs/scheduled-tasks.md`), not a hosted service. Nothing runs while Orvlet is closed; a check
that was due while the app was closed runs once at the next start.

## Settings and state

One private file on the machine that runs the agent: `~/.orvlet/cli/proactive-watcher.json`
(mode 0600, atomic write, serialized). The Local Host owns it; the agent never writes it. Missing
file means off.

```json
{
  "version": 1,
  "enabled": false,
  "intervalHours": 6,
  "morningHour": 9,
  "topics": ["release", "invoice", "school"],
  "disabledSources": ["messages"],
  "room": { "workspacePath": "/Users/me/Work", "workspaceIdentity": "worktree:billing", "roomId": "room_ab12cd34" },
  "lastCheckAt": 1793000000000,
  "lastBriefDate": "2026-10-29",
  "seenItemIds": ["mail:123"],
  "pendingActions": [
    {
      "id": "act_1",
      "itemId": "account:acct-0123456789ab:mail:INBOX:124",
      "kind": "send",
      "summary": "Send email via Work mail to alex@acme.test: \"Re: Invoice INV-42\"",
      "body": "Received \"Invoice INV-42\" — following up today.",
      "origin": {
        "workspaceKey": "worktree:billing",
        "workspacePath": "/Users/me/Work",
        "workspaceIdentity": "worktree:billing",
        "roomId": "room_ab12cd34"
      },
      "target": {
        "type": "account_mail",
        "accountId": "acct-0123456789ab",
        "accountLabel": "Work mail",
        "accountIdentity": "me@acme.test",
        "accountRevision": "rev_0123456789abcdef01234567",
        "to": ["alex@acme.test"],
        "subject": "Re: Invoice INV-42",
        "body": "Received \"Invoice INV-42\" — following up today."
      },
      "createdAt": 1793000000000
    }
  ],
  "createdAt": 1793000000000,
  "updatedAt": 1793000000000
}
```

- `enabled` is off by default. Turning it on requires at least one topic, 1–20 topics of 1–120
  characters; changing any setting does not run a check by itself.
- `intervalHours` is 1–168, default 6 (every few hours). `morningHour` is 0–23, default 9 (local
  time).
- `disabledSources` (optional, at most 50 source ids) lets the user turn individual connected
  sources off without turning off the watcher; omitted or empty checks every registered source.
- `room` is the Work chat room that receives the brief (a real room of the selected local
  project). Without it the watcher records the check time (`lastCheckAt`) but posts nothing; the
  Settings view says a room is needed.
- `lastCheckAt`, `lastBriefDate`, `seenItemIds` (at most 500), `answeredActionIds` (optional, at
  most 500 action IDs already approved and sent or declined), `pendingBrief` (optional crash-recovery
  record `{ localDate, room, idempotencyKey, text, itemIds, actions, evaluatedAt }` written before
  room delivery and cleared once finalized) and `pendingActions` (at most 20) are **state**, written
  by the Host. `pendingActions` capacity never evicts `in_flight` or `uncertain` entries (preserving
  their retry barrier) and caps newly admitted action proposals to the remaining non-protected
  slots. The file keeps state across restarts and across separate Host instances so Orvlet does not
  repeat a check, duplicate a brief, mismatch a delivered brief's actions after a crash, or
  resurrect an answered action.
- An unreadable or invalid file is reported and never overwritten.

## Connected sources

The Host reads the sources it already owns; this row adds no account, credential, relay or
background sync:

- **Mail** (local Apple Data helper): recent Inbox messages from the existing read-only adapter
  (`automationAppleMailSource.ts`), only while the helper is available and the user granted Mail
  Automation. Message contents are not stored in the watcher file; only the item id, source,
  subject and bounded summary used in a brief.
- **Calendar** (local Apple Data helper): today's and tomorrow's events from the read-only
  `calendar_list_events` tool. An upcoming event is noticed now (its summary carries the real
  start time), so a morning brief can include it. A due-invoice event proposes one exact reminder
  action; the check still never runs it.
- **Messages** (local Apple Data helper): recent inbound messages of the listed chats, read with
  the read-only `messages_list_chats`/`messages_read` tools. Only the sender, chat name, time and a
  bounded excerpt reach the watcher file. Inbound messages are candidates like mail.
- **Connected accounts** (`specs/account-connectors.md`): accounts the user enabled for the chosen
  room's local project in Settings → Connectors → Accounts (`AccountConnectorSummariesHost` and
  `AccountConnectorAgentHost`):
  - **Slack** (`slack_history` on the account's configured channels): recent channel posts in the
    check window. Every connected-account read verifies `provenance.revision` against the account
    summary's `revision` (and, when `slack_history` lazily discovers `identity`, against a refreshed
    summary whose `senderIdentity` and `revision` both match `provenance.identity` and
    `provenance.revision`). When the account allows `slack_post`, carries that verified
    `senderIdentity` and matching `revision`, and a post asks for a reply or urgent action, the item
    proposes an exact `send` action targeting that Slack account and channel; if credentials,
    channels or settings rotated while `conversations.history` was in flight—even to another token
    with the same displayed `identity`—the stale channel result is rejected without attributing old
    history to the newer `accountRevision`.
  - **Mail, Gmail and Microsoft 365** (`mail_search` on readable inbox/custom mailboxes, skipping
    sent, drafts, spam, trash and archive): recent message headers (`from`, `subject`, `date`);
    message bodies are never fetched or stored by a watcher check. When the account allows
    `mail_send` and an inbound message has a replyable address (not `no-reply`) and asks for action,
    the item proposes an exact `send` reply targeting that mail account and recipient.
  - **Google Drive, OneDrive and cloud files** (`files_list` at `/`): non-folder files modified in
    the check window. Routine cold OAuth refresh-token rotation under an unchanged `oauthGrant.id`
    propagates a coherent `(account, secret)` pair so `provenance.revision` still matches the
    account summary's `revision` and valid Gmail/Microsoft 365 and Drive/OneDrive items are
    retained without false revision-conflict drops.
  - Items whose title or excerpt explicitly requests paying, signing or deleting record an exact
    `action` with `kind: "pay" | "sign" | "delete"` and never propose an automatic send.
  - Remote workspaces never read or use connected accounts; `Work offline` refuses account reads
    cleanly. A failure in one account, channel or mailbox is reported for that check without
    stopping the remaining accounts or sources.
- **Other connected sources**: any source adapter registered by the Host may return items in the
  same shape. The watcher never contacts a source that is not registered or that the user listed in
  `disabledSources`, and a source failure is reported for that check without stopping the others.

An item is `{ id, source, title, summary?, occurredAt, needsAttention, priority 0–3, topics?,
action? }`. Only `needsAttention` items are candidates; `action` is `{ kind: "send" | "pay" |
"sign" | "delete", summary, body?, target? }` and describes **what would happen**, never performs it.

## The check and the brief

A check is due when the watcher is on and `now - lastCheckAt >= intervalHours`. A due check always
advances `lastCheckAt`, even when no source returns an item, while reading connected sources over the
7-day candidate window (`PROACTIVE_WATCHER_ITEM_WINDOW_MS`, deduplicated by `seenItemIds`) so
`before-morning` and `already-briefed` checks never drop unseen items before the next morning brief.

A **morning brief** is sent when all hold:

1. the local hour is at or after `morningHour`;
2. `lastBriefDate` is not today (local date);
3. at least one unseen attention item matches a user topic.

Topic matching is case-insensitive substring matching on the item's title, summary and declared
topics; with several topics any match counts. Items are ordered by priority (high first), then by
time. At most eight items are included. Every included item is marked seen; items that do not
match stay unseen for a later brief.

The brief is one message in the chosen Work chat room, posted by the rooms service as an
`orvlet-rooms` line, for example:

```
Morning brief — Thu 29 Oct 2026

2 items need attention:
1. [Mail] Invoice from Acme is due today — Acme sent invoice INV-42.
2. [Mail] Release candidate failed — The nightly build reports two failures.

Action (needs approval): Reply to Alex about the invoice.

Nothing has been sent, paid, signed or deleted. Approve an action in Settings → Bot to run it.
```

When nothing needs attention, the check posts nothing and `lastBriefDate` does not move, so a later
check that day can still send the one brief. When the brief has no action, the action sentence is
omitted. The message is bounded (8 items, 500 characters per line) and never contains a credential
or a source's raw body.

## Attention rating (rows 2771, 2778)

The watcher decides what needs attention itself, on this Mac. Source items arrive as candidates; each is rated by
`rateAttention` (`packages/shared/src/proactiveAttention.ts`), a small logistic model: built-in cues (urgent wording such
as due, overdue, today, failed, approval, invoice; bulk wording such as newsletter, unsubscribe, promotion), the source's
own priority, and learned weights per feature (source, sender, the item's longer words). `needsAttention` is the model's
score ≥ 0.5 and the priority 0–3 comes from the score; only those items can enter a brief. Nothing is uploaded: the model
and the items run in the Local Host, and no network call is made to rate.

- **Feedback.** Settings → Bot lists the items of recent briefs (at most 50 kept) with their score and **Useful** /
  **Not useful**. Approving a pending action counts as useful, declining as not useful. Each item can be rated once
  (`rateWatcherItem`); a rating takes one logistic step on that item's features (`learnAttention`) and is kept as an
  example (at most 200).
- **Scored against the user's ratings.** `scoreAttention` re-rates every kept example with the current weights and
  reports the share the model now classifies as the user did, with the counts of useful and not useful ratings; Settings
  shows "Agrees with N% of your M ratings". Before any rating it says ratings come from cues only.
- **Numbers trace to results.** Before a brief is posted, `untracedBriefNumbers` checks every number in it: the item count
  and list indices, or a number that appears in an item a source returned in this check. A brief that states any other
  number is not sent (the check reports why).
- State: `proactive-attention.json` next to the watcher file (mode 0600): `{ version, model { bias, weights, examples },
  recent }`. Deleting it resets learning.
- Verification: `packages/shared/test/proactiveAttention.row2771.test.ts`, `packages/services/test/proactiveAttention.row2771.test.ts`.
- **Calendar and Messages.** `packages/services/test/proactiveWatcherSources.row2771.test.ts` maps both helpers' output, includes today's upcoming event, and proves an approved send posts its exact body once into a real Work chat room (and stays pending when the body is missing). `tests/fixtures/proactive-watcher-real-app.row2771.mjs` runs the real desktop app with a fake local Apple Data helper: one brief with Mail, Calendar and Messages items, the newsletter left out, the exact action approved once, the ratings scored, and no non-loopback renderer page HTTP(S) request (`page.on("request")`, which inspects renderer requests only).

## Exact actions and approval

- Every item with an `action` that is included in a brief adds one `pendingActions` entry bound to
  its originating local workspace and destination `origin` (`{ workspaceKey, workspacePath,
  workspaceIdentity?, roomId }`, where `workspaceKey` is `room.workspaceIdentity?.trim() ||
  room.workspacePath.trim()`), with the exact `kind` (`"send" | "pay" | "sign" | "delete"`), a
  human-readable `summary`, and—for a `send`—the exact message `body` and structured `target`:
  - `{ type: "room", roomId }` (or `target` omitted in legacy files): posts `body` into `roomId` of
    the originating Work chat project as the user's own message;
  - `{ type: "account_mail", accountId, accountLabel, accountIdentity, accountRevision, to, cc?,
    subject, body }`: sends that exact email from `accountId` via the Host's `AccountWrite`
    `mail_send` executor;
  - `{ type: "account_slack", accountId, accountLabel, accountIdentity, accountRevision, channel,
    channelLabel, text }`: posts `text` to `channel` on `accountId` via the Host's `AccountWrite`
    `slack_post` executor.
  The brief shows `summary` verbatim. Legacy `proactive-watcher.json` entries without `origin`,
  `accountIdentity` or `accountRevision` still load so existing user settings and state are
  preserved and stale entries can be declined, while **Approve** refuses unbound or unpinned entries.
- **Nothing runs from the check.** The watcher check only records the pending action; it never
  sends, pays, signs or deletes anything.
- **Workspace and destination binding.** Before dispatch, `approve: true` verifies that `file.room`
  is still a local workspace room matching `action.origin` across `workspaceKey`, `workspacePath`,
  `workspaceIdentity` and `roomId` (and `target.roomId` for room sends). Any mismatch—including
  identical `workspacePath` values with different `workspaceIdentity` values, a changed `roomId`, or
  `room: null`—is rejected before any send or dispatch state change.
- **Pinned sender identity and account configuration revision.** Connected-account `send` actions
  pin the actual sender `accountIdentity` (the outgoing `From` address or verified OAuth email/UPN
  for mail, and the verified `Team / user` from Slack `auth.test` for Slack) and `accountRevision`
  (a SHA-256 digest of the account's settings, sender identity and credential/grant binding—using
  `oauthGrant.id` for coherent OAuth grants so `accountRevision` stays stable across routine OAuth
  refresh-token rotation and changes on every reauthorization, address, server, channel list, scope,
  identity, password or token change).
  Before dispatch, Orvlet re-reads the live account summary for `origin.workspaceKey` and refuses
  approval if the account was removed or disabled for that project, lacks the write operation or
  channel, or its live sender identity or `revision` differs from the pinned values. In addition,
  `executeProactiveWatcherAction` passes `expectedSenderIdentity` and `expectedRevision` inside the
  runtime-validated `interaction/accountConnector` request, and the connector Host verifies both
  against the exact `(account, secret)` snapshot loaded once for that write call (failing closed
  with `conflict` before any send if the account or secret changed between summary inspection and
  dispatch).
- **File lock, non-blocking source checks, and cross-process orphan recovery.** Every mutation of
  `proactive-watcher.json` uses `@orvlet/shared/node`'s `withFileLock`, which never steals a lock
  held by a live PID regardless of elapsed age (reclaiming only exited PIDs or ownerless corrupt
  records after grace). Source reads and brief delivery run outside `withFileLock` so slow sources
  never block `answerWatcherAction` or `updateWatcher`. Before delivering a morning brief, a check
  claims a live-PID brief lease (`proactive-watcher.json.brief.lease`) and persists `pendingBrief`
  (the exact brief `text`, `itemIds`, candidate `actions`, `room`, `localDate` and deterministic
  `idempotencyKey`) to `proactive-watcher.json` under `withFileLock` before calling `deliver`
  (failing closed without delivering if that pre-delivery write fails). On confirmed delivery, it
  re-acquires `withFileLock`, finalizes `lastBriefDate`, `seenItemIds` and `pendingActions` from
  that exact `pendingBrief` (preserving its eligible `pendingBrief.actions` even if `enabled` was
  turned off while delivery was in flight, subject to `answeredActionIds`, duplicate-ID, and
  `pendingActions` capacity/barrier protections), and clears `pendingBrief`; on a definite pre-commit delivery error
  (when the Work chat board was read cleanly and confirmed not to have applied `idempotencyKey`), it
  clears `pendingBrief` so a later check can retry cleanly. While any live process holds
  `brief.lease` for an active `pendingBrief`, `reconcileLocked`, `updateWatcher` and `check`
  preserve `pendingBrief` untouched even if `file.room` or the local date changes, refusing to
  discard `pendingBrief` or send a second brief until the active owner finishes or its lease expires
  and `pendingBrief` is reconciled against `pendingBrief.room`. When no live `brief.lease` is
  active, orphan reconciliation checks `isBriefDelivered(pendingBrief.room,
  pendingBrief.idempotencyKey)`: if `true`, it finalizes `pendingBrief`'s exact `lastBriefDate`,
  `seenItemIds` and `pendingActions` verbatim (even if `enabled` was turned off, or source data,
  `file.room`, or the local date changed after a crash); if `false` (the room log is readable and intact without `idempotencyKey`),
  it clears the undelivered `pendingBrief`; if reading or parsing the room log fails (delivery
  outcome unknown), it retains `pendingBrief` on disk and blocks destructive reconciliation or new
  brief evaluation until the room log is readable again. Every post-read and post-delivery commit re-reads the fresh
  `proactive-watcher.json` under `withFileLock`, respects the latest `enabled`, `topics`,
  `morningHour`, `intervalHours`, `disabledSources`, `room`, `lastBriefDate` and `answeredActionIds`,
  preserves all `in_flight` and `uncertain` entries within the 20-entry `pendingActions` cap, and
  never overwrites concurrent settings edits or resurrects actions approved, sent or declined before
  or during the check.
- **Pre-send dispatch persistence, uncertain outcomes and idempotency.** `answerWatcherAction({
  actionId, approve })` serializes state transitions under `withFileLock`. `approve: false` removes
  a pending or uncertain entry without running anything (refusing while a live in-process or
  cross-process dispatch lease is active). `approve: true` validates `kind === "send"`,
  workspace/destination binding and live account identity/revision first, then atomically persists
  `dispatch: { state: "in_flight", idempotencyKey, startedAt, updatedAt, ownerPid, ownerToken }` and
  a `0600` per-dispatch lease file (`proactive-watcher.json.dispatch-<actionId>.lease`) **before**
  invoking `executeAction` (failing closed without sending if that write fails). Every state write
  validates `proactiveWatcherFileSchema` and the 512 KiB size limit before atomic rename:
  - **Active vs orphaned `in_flight`:** Same-process checks require `ownerToken` in memory; other
    processes verify `ownerPid` is alive and matches the per-dispatch lease file. Orphan recovery
    always executes a fresh read-modify-write inside `withFileLock` so a live send in another
    process is never marked uncertain and a concurrent completion is never overwritten.
  - **Confirmed success:** removes the pending action, records its ID in `answeredActionIds`, and
    clears its lease under `withFileLock`; if saving the completed file fails, `in_flight` remains
    on disk (backed by an in-memory latch and removed lease so recovery marks it `uncertain`) and a
    retry cannot send again.
  - **Definite pre-send failure** (`Work offline`, `auth` / `scope` / `notFound` / `invalid` /
    `resource` / `conflict`, TCP/DNS/TLS pre-connect failure, OAuth refresh failure before the write
    POST, Slack `{ ok: false }`, HTTP 3xx/4xx, or an explicit SMTP error before or on `DATA`): clears
    `dispatch` only if `in_flight` still belongs to `ownerToken`, allowing retry or decline.
  - **Ambiguous / uncertain outcome** (SMTP connection drop/timeout after `DATA` body transmission
    starts without a status reply; HTTP write POST timeout, connection reset, `5xx`, unexpected
    `2xx` status such as `201`/`202`/`204` where `200` with a confirmed receipt ID is required, or
    malformed/unconfirmed `2xx` body; or a crash/restart leaving an orphaned `in_flight` on disk):
    persists
    `dispatch.state = "uncertain"` with `dispatch.error` sanitized to a single line and bounded to
    at most 1,000 characters (preserving the no-retry / **Decline** guidance) so maximum-length
    errors always reload and decline cleanly.
  - **Idempotency:** Work chat room briefs (`pw-brief:<workspaceKey>:<roomId>:<localDate>`) and room
    sends (`pw-action:<actionId>`) commit deterministic `team-board` event IDs deduplicated by
    `foldTeamBoardLog`. `mail_send` derives a deterministic RFC 5322 `Message-ID` (and Microsoft
    Graph `internetMessageId`) from `idempotencyKey`. Slack `chat.postMessage` has no server-side
    idempotency key, so persisted `in_flight` / `uncertain` gating prevents duplicate posts.
  - A missing executor or a `pay`, `sign` or `delete` entry reports "This action cannot run on this
    host." before `in_flight` is written and keeps it pending.

## Interface

- Settings → Bot shows **Proactive watcher**: the on switch, the interval (1, 2, 3, 4, 6, 8, 12 or
  24 hours), the morning hour, the topic list (one per line), per-source switches for the Host's
  registered sources (`disabledSources`), the Work chat room picker and the last check / last brief.
  **Check now** runs one check. Pending actions show the exact sentence, the actual sender identity
  (`From: <identity>` for mail, `Sender: <team / user>` for Slack) alongside the account label,
  recipient/channel and exact message body, and **Approve** / **Decline** controls.
- When a pending action's originating workspace/room changed, its sender account identity or
  configuration revision changed, or an earlier send had an `uncertain` outcome, the action row
  states the exact reason (including pinned vs live sender identity when changed) and **Approve**
  refuses to resend.
- The section says plainly when the watcher is off, when no room is chosen and when a helper or
  account reports an error; none of those runs anything.

## Limits

- No new network operation: the watcher only reads sources the Host already has and never starts a
  sync, polling loop or connection of its own.
- No action runs without an explicit approve call for the exact pending id, and `pay`, `sign` and
  `delete` never execute automatically.
- No item is repeated in a later brief (`seenItemIds`), and no more than one brief is sent per
  local day.
- Deleting the watcher file turns it off and drops pending actions; nothing is sent.
- The watcher is unavailable in a remote workspace (the file, connected account credentials and the
  Work chat log belong to the local Host).

## Verification

- `packages/shared/test/proactiveWatcher.row1757.test.ts`: opt-in, interval, morning window,
  once-per-day, topic and attention filtering, ordering, the eight-item bound, exact-action text
  and structured targets, idempotent approval and no execution on decline.
- `packages/services/test/proactiveWatcher.row1757.test.ts`: a real settings/state file, a real
  Work chat board with a room, two checks separated by a restart (no repeat), crash recovery after
  room brief delivery with changed source data on restart (preserving the delivered brief's exact
  items and actions), a check with nothing needing attention (no message), a source failure, a real
  pending action approved once, and a decline that runs nothing.
- `packages/services/test/proactiveWatcherMail.row1757.test.ts`: the Mail adapter maps recent
  Inbox messages into source items without storing bodies, and is absent without the helper.
- `packages/services/test/proactiveWatcherConnectedApps.row1757.test.ts`: connected Slack, Google
  (Gmail and Drive) and IMAP/SMTP mail over the desktop Host plus the unwired `packages/services`
  Microsoft 365 / Google OAuth host over loopback servers (Desktop Microsoft 365 is not wired), per-source
  disablement, failure isolation, zero writes during a check, approved `mail_send` and `slack_post`
  executed once, `pay` / `sign` / `delete` held unexecuted until declined, definite pre-send vs
  ambiguous/uncertain transport failures, post-send persistence failure, restart recovery from
  `in_flight`, concurrent approvals, workspace/destination changes (including identical
  `workspacePath` with different `workspaceIdentity`), and sender account identity, configuration
  and credential changes.
- `tests/fixtures/proactive-watcher-connected-apps.row1757.mjs`: real desktop Electron app with
  connected Mail (IMAP/SMTP) and Slack accounts over loopback IMAP/SMTP and Slack Web API stand-ins
  plus the fake local Apple Data helper (Google Gmail/Drive is covered in
  `packages/services/test/proactiveWatcherConnectedApps.row1757.test.ts`, not this desktop fixture),
  configuring Capabilities → Agents → Proactive watcher, delivering one morning brief across connected
  Mail, connected Slack and local sources into Work chat, verifying zero SMTP/Slack writes before
  approval, approving exact `account_mail` and `account_slack` sends, holding a `pay` item unexecuted
  until declined, and observing zero non-loopback HTTP(S) requests from the renderer page
  (`page.on("request")` inspects renderer requests only and is not a host-wide network proof).
