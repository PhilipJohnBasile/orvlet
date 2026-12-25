# One fresh retry after a denied action (row 892)

## Goal

When the user denies a task's tool request and then changes their mind, they can approve exactly
one fresh retry of exactly that action from the denied row, instead of asking the model to try
again and hoping it repeats the same call. The denial stays in the conversation as it happened;
the retry is a new, separately recorded call. Nothing about rules, modes, hard limits or the
approval prompts of other kinds of request changes.

This replaces the excluded "retry a reviewer denial" comparator feature: the approval reviewer
never denies (`specs/approval-reviewer.md`), so the retry applies to the user's own **Deny**.

## What can be retried

- Only a permission request of the task's own session that the user answered with the **Deny**
  option in Orvlet (the v4 `resolveInteraction` answer whose option is the request's deny option).
  `v4AnswerToPermissionResponse` marks such an answer `deniedByUser`; a client payload cannot set
  it, and an auto-review refusal, a Full access answer, an unknown option and a legacy client's
  reverse-RPC answer are never marked.
- Never: a call refused by a deny rule, Plan mode, a read-only profile, a hook, the shell policy,
  Orvlet's private-state or protected-file checks; a request that Stop cancelled or that timed out;
  a request forwarded from a subagent or workflow actor; an ACP client's rejection; a call that is
  itself a retry. Those keep their existing behavior.
- At most one retry per denied call, and only while the agent run that recorded the denial is
  still the session's owner.

## Ownership and state

- **The session runtime owns the retry authority.** `DeniedActionRegistry`
  (`apps/orvlet-cli/packages/core/src/permission/denied-action-retry.ts`) lives in the agent
  process's memory, one per main session runtime. When the user denies a request, the permission
  flow records `{ toolCallId, toolName, input, actionDigest }`, where `actionDigest` is the SHA-256
  of the canonical JSON of `{ toolName, input }` (the exact input the permission check evaluated).
  It keeps the latest 32 denials of the session. Nothing is persisted: a restart, a new agent
  process or a deactivated session restores no retry authority.
- **The projection only reflects it.** The `permission_resolved` event of such a denial carries
  `deniedByUser: true` and `retryActionDigest`; the v4 projection gives the tool row
  `userDenied: { retryActionDigest }`. When a retry is admitted the runtime appends the live-only
  `denied_action_retry_admitted` event (`{ toolCallId, retryToolCallId }`) and the row becomes
  `userDenied: { retriedAs }`. Rows hydrated from the transcript after a restart carry no
  `userDenied`, so no retry is offered.

## Command and admission

The desktop sends the v4 command `retryDeniedToolCall` with `{ target: { rowId, entityId }, actionDigest }`
(`entityId` is the denied call's id, the tool row's stable identity). It is a row-targeting command, so it must name the log epoch of
the projection it was rendered from (`baseLogEpoch`); it is not a compare-and-set command, because
the revision moves while a turn runs. Event order:

1. CommandInbox admits it in the session's FIFO order. A different log epoch is `stale`
   (`proto.staleLogEpoch`): the control belonged to an earlier run. The row target must still be a
   tool row offering a retry with the same digest, otherwise `stale` (`guard.retryUnavailable`).
2. The handler refuses while a turn runs or a foreground command is active (`failed`,
   `activeTurn`: "Wait for this task to finish or stop it first."). Handler refusals use the
   gateway's existing domain-error path, so they arrive as `failed` with that reason code.
3. The runtime consumes the registry entry before anything else (`admitDeniedActionRetry`). An
   unknown entry, a digest that differs from the recorded action, or an entry already used is
   refused (`failed`, `guard.retryUnavailable`) and executes nothing; a changed digest consumes
   nothing. Duplicate clicks are therefore at
   most one admission; a resent envelope with the same command id is `duplicate`.
4. The runtime grants a one-use approval bound to the session, a fresh call id
   (`retry_<uuid>`), the tool name and the recorded digest, appends
   `denied_action_retry_admitted`, and starts a turn whose visible user message is "Retry once:
   <tool> (call <id>). I approved this one retry." The handler returns before the turn runs, so
   Stop and other commands are not queued behind it.
5. Before the model is asked anything, the turn runs the recorded action once under the fresh call
   id through the normal tool executor. The call is shown as its own row (an assistant carrier
   hidden from the provider, like a `!command` row) with its result; the model receives the result
   in a `composer_context` reminder and then continues the task.
6. The one-use approval is revoked when the turn ends, whether or not it was used.

## Permission behavior of the retry

The retry passes every check an ordinary call passes, in the same order: input validation,
PreToolUse hooks, deny rules, Plan mode and read-only profiles, Orvlet's private state and protected
files, the shell policy, secret files and folders outside the project. Any deny refuses the retry
and nothing runs ("still refuses hard limits"). The one-use approval answers only the ordinary
approval prompt (no options policy, or the session-scoped variant) of exactly the recorded action:
same call id, same tool, same input digest. The answer is recorded like **Allow once**
(`permission_resolved` allow with the reason "Approved once: retry of a denied action") and never
saves a rule or grants Full access. Any other prompt (secret file, folder outside the project,
plugin change, live artifact, shell policy, an always-ask tool such as typing into a terminal,
a workflow script) is shown to the user as usual, and the retry runs only if the user allows it
there. A modified input (a hook rewrote it) no longer matches the digest and asks normally.

## Stop, replacement and restart

- Stop during the retry turn aborts it through the turn's signal: if the call had not started, it
  never runs; a pending prompt is cancelled.
- A rewind, edit or fork that removes the denied row makes the command `stale`; a new agent
  process for the session makes it `stale` by log epoch; a second retry of the same row is
  rejected; a changed digest is rejected.
- After a restart the denied row reads as it was recorded and offers nothing.

## Desktop

- A denied tool row (inside the turn's work, which may be collapsed under "Worked for …") shows
  **Denied** and, while the projection is live and the row offers a retry, a **Retry once** button. It opens an inline confirmation that names the action with the same
  one-line summary as the approval prompt ("Run this again: Run a shell command: …") and says:
  "Orvlet runs exactly this action one more time. Rules, Plan mode and special approvals still
  apply." **Retry once** sends the command; **Cancel** closes the confirmation.
- Any answer other than `accepted` or `duplicate` shows "This retry is no longer available." and
  sends nothing more from that row. A row whose retry was used reads "Denied · Retried once".

## Verification

- `apps/orvlet-cli/packages/core/test/denied-action-retry.test.ts`: digest stability, recording,
  one-time consumption, changed digest, unknown entries, bounds, one-use approvals and revocation.
- `apps/orvlet-cli/packages/core/test/denied-action-retry-permission.test.ts`: through the real
  permission flow, a user denial is recorded and a rule/hook/Stop denial is not; the approval
  answers one ordinary prompt of the exact action and never a deny rule, Plan mode or a special
  prompt.
- `apps/orvlet-cli/packages/bootstrap/test/v4-denied-action-retry.test.ts`: the real protocol
  agent with a scripted model: a denied command runs zero times, then exactly once after one
  admitted retry with a fresh call id and no second prompt; repeated, changed-digest, stale-epoch
  and busy retries run nothing; a retried secret-file read shows its special prompt again and Stop
  there runs nothing; editing the turn removes the denied row and its retry is stale; a restarted
  agent offers and accepts no retry. Rule and Plan mode refusals of a retry are covered by the
  permission-flow test above.
- `packages/ui/test/deniedActionRetryRow.test.tsx`: the row shows Retry once only with a live
  retry and sends the command with the row target, digest and log epoch.
- `tests/fixtures/denied-action-retry-real-app.row892.mjs`: a real source-built desktop run on an
  isolated profile denies a scripted command in the permission panel (zero runs), cancels and then
  confirms Retry once (exactly one run, no second prompt, no second retry offered) and, after a quit
  and relaunch, finds no retry offered.
