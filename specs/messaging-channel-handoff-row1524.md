# Enrolled cross-channel continuity with acknowledged handoff (row 1524)

Extension of `specs/messaging-channels.md` and
`specs/channel-context-link.row1373.md`, built on the existing `/link`
substrate (`AgentContextLinkCodes`). Verified against loopback channel doubles
and a local acknowledgment endpoint; live bot credentials and a live human
destination are owner supply and are not claimed.

## Enrollment

- A chat joins a verified conversation (one Orvlet task: `taskId` plus its
  workspace key) only after explicit enrollment. An enrollment record holds
  the channel id, chat id, role (`participant` or `human-destination`), the
  verified conversation, the context permission recorded at enrollment
  (`none` or `reviewed-only`), and its creation and revocation times.
- Enrollment requires the chat's sender side to be allowlisted already (the
  existing channel allowlist); enrolling a non-allowlisted chat is refused and
  the refusal is recorded. Enrollment never adds a sender to an allowlist.
- Joining through `/link`: an unenrolled (or non-allowlisted, or revoked) chat
  using a link code is refused **before** the code is consumed, and the
  refusal is recorded. An enrolled chat's code is consumed through the row
  1373 registry; if the code names a different conversation than the
  enrollment, the join is refused and recorded (the consumed code cannot be
  replayed). A matching join is recorded as an outcome.

## Retained context

- Context is retained for a verified conversation only when it is marked
  reviewed and the recording chat is an enrolled participant whose recorded
  permission is `reviewed-only`. Unreviewed text and text from chats enrolled
  with permission `none` are not retained.
- What a chat may read back is filtered by the permission recorded at its own
  enrollment: a `none` enrollment reads nothing; a `reviewed-only` enrollment
  reads the conversation's reviewed entries. Permissions are a snapshot from
  enrollment time, so two enrolled channel doubles on one conversation retain
  exactly what each enrollment permitted.

## Acknowledged handoff

- Triggering a handoff packages exactly the reviewed context package given by
  the caller (its SHA-256 is recorded) and delivers it once to the enrolled
  `human-destination` enrollment through the caller's delivery function (a
  channel send in production, a loopback double in tests). A destination that
  is not an active `human-destination` enrollment for that conversation is
  refused and recorded; nothing is delivered.
- The handoff state machine is `awaiting-acknowledgment` → `acknowledged`.
  It persists to disk (0600 JSON next to the messaging-channels store) so an
  awaiting handoff survives restart. An unacknowledged handoff is never
  reported as completed.
- Acknowledgment requires the per-handoff acknowledgment token carried in the
  delivered envelope (only its hash is stored) from the destination
  enrollment. A wrong token or a different enrollment is refused and recorded;
  the handoff stays awaiting. A correct acknowledgment completes the handoff
  and writes the outcome record showing the handoff result.
- Outcome records list joins, handoff deliveries, acknowledgments and refusals
  with times. Message text beyond the reviewed package is not logged.

## Verification

`tests/messaging-channels-handoff.row1524.test.ts`: two loopback channel
doubles enrolled on one conversation with different permissions, `/link` joins
and recorded refusals through the real `AgentContextLinkCodes`, retained-
context permission filtering, a handoff delivered to a local HTTP
acknowledgment endpoint on 127.0.0.1 that stays awaiting across a registry
restart until the endpoint acknowledges with the envelope token, and wrong-
token refusal. No live platform account or real human destination is exercised.

## Wiring (messaging-channels controller)

`MessagingChannelsController` accepts an optional `ChannelHandoffRegistry`;
`channelsMain.ts` constructs one beside `messaging-channels.json` and passes it
in. Settings commands `enrollChat`, `revokeEnrollment`, `triggerHandoff` and
`acknowledgeHandoff` reach the registry through the controller: enrollment uses
the channel's existing sender allowlist, handoff delivery sends the reviewed
package and its acknowledgment token to the destination chat through that
channel's outbox, and the channels state carries enrollment, handoff, outcome
and refusal summaries. Once any enrollment is active, `/link` joins resolve
through the registry (refusals recorded, code not consumed for an unenrolled
chat); with no active enrollment the row-1373 `/link` behavior is unchanged.

## Retained-context capture and channels UI (wave 4)

- The inbound router records retained context through an optional
  `recordRetainedContext` dependency. Only ordinary (non-command) message text
  that the router actually delivered into a task — a successful `task.start` or
  `task.send` through a window — is passed on, marked `reviewed: true` (it was
  accepted from an allowlisted sender into the verified conversation). Commands,
  refused follow-ups and undelivered text are never retained. A retention
  failure is logged and never blocks message handling.
- The controller wiring supplies that dependency only when the sending chat has
  an active enrollment, so unenrolled chats produce no refusal records for
  ordinary traffic; for enrolled chats the registry's own permission rules still
  decide (`reviewed-only` retains, `none` does not).
- Settings → Messaging channels shows a handoff panel when the state carries
  handoff summaries: enrollments (each active enrollment has a **Revoke** action
  sending `revokeEnrollment`) and handoff statuses, an **Enroll chat** form
  sending `enrollChat` (channel, chat id, task id, workspace, role and context
  permission), a reviewed-package form that sends `triggerHandoff` to a chosen
  active `human-destination` enrollment, and an acknowledgment form that sends
  `acknowledgeHandoff` with the one-time token from the delivered envelope. The
  UI never shows package text or tokens from state (there are none there).

## Not in this slice

- Live messaging/voice channels and a live acknowledging human remain owner
  steps.
