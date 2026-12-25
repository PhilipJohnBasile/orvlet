# Agent-drafted feedback report

The agent can prepare a feedback report from failures in the current task and show the user a
redacted preview in the existing Feedback dialog (`specs/issue-feedback.md`). When repeated tool
calls fail, the agent should offer to prepare a report. When the user asks to report a mistake, the
agent may prepare one directly. The user decides whether to open the prefilled issue in a browser.

## Behavior and ownership

- The report is drafted by the current agent from its task context. The model-facing
  `app_draft_feedback_report` app-control tool accepts only a title and description; it does not
  accept a URL, attachment, workspace, task id, or destination. Like other agent tool calls, its
  bounded arguments and generic result remain subject to the task's normal transcript persistence.
- The existing AppControl Host routes the request only to the window for the agent's own workspace
  and session (`specs/app-control-tools.md`, "Ownership and routing"). The renderer owns the
  transient draft state and opens the existing Feedback dialog. No database, transcript, log, or
  settings record is created.
- The Feedback dialog sends title and description through `buildIssuePreview` before displaying or
  opening them. The existing secret, e-mail and home-folder redaction applies to both manually
  entered and agent-drafted text. The dialog shows the exact redacted text and redaction count.
- After repeated tool failures, the agent offers to prepare a report and calls the tool when the user
  agrees. When the user flags an agent mistake, the agent may prepare and show a draft directly. It
  does not claim an issue was submitted. It does not open a URL on its own.
- The active agent turn owns a transient count of consecutive completed tool failures. After a
  completed batch leaves at least three consecutive failures, the runtime appends one bounded,
  model-only reminder to offer a local feedback draft, only when `app_draft_feedback_report` is
  exposed to that turn. The model writes the offer; the runtime does not insert assistant text or
  invoke the tool. An actual successful result resets the count. Permission denials, cancellations,
  unavailable or rejected calls, and feedback-draft calls break the sequence and never trigger it.
  The reminder contains no tool arguments, output, paths or error text. It is added at most once
  per turn, after all sibling tool results are committed and before the next model request, with
  no new request or retry. The count is not persisted or restored across turns. Full and Compact
  use the same path; Minimal and contexts without the exposed tool do not receive the reminder.
  The executor marks results as having started only after its actual `ToolCallStarted` event
  boundary, after admission and permission checks. The counter reads that internal result fact
  in both streamed and ordinary execution; scheduled events and the turn's partial event list
  cannot establish execution. The fact is not copied into model-visible tool content.
  The reminder is appended only to the active turn's request state, never committed to canonical
  conversation history. A later user turn receives the actual assistant offer and user reply,
  without the prior reminder. Consent can then proceed through the normal tool approval path;
  a new failure sequence starts counting from zero and may receive its own single reminder.
  The shared recordable-entry boundary also excludes this reminder when clear, truncate,
  summarizing compaction, microcompaction or context rewind rebuilds canonical history, and
  when normal or compact model requests are recorded. The active turn's provider projection
  retains it. This exclusion classifies only the feedback-offer attachment and the existing
  output-token continuation entry; other historical reminders keep their persistence semantics.
  Compacted session storage and restart hydration cannot restore this transient instruction.
- Only the user's **Open issue in browser** action calls `IPlatformService.openExternal`. Orvlet
  does not upload, save, or attach the draft automatically. The user reviews and submits the issue
  in their browser.

## Boundaries and failure behavior

- The operation is available only where the existing app-control Host port and its owning renderer
  are attached. The CLI, headless runs, subagents, workflow actors and automations cannot use it.
- The operation reuses AppControl's existing view permission group. It does not grant access to
  tools, files, settings, credentials, or external services.
- Its approval title and action explicitly name the feedback draft. The explanation says that
  approval opens this task's local Feedback dialog with a redacted draft for review, without
  opening a browser or submitting the report. The subject shows only the bounded draft title,
  using the existing shared secret, e-mail and home-folder redaction before clipping; an absent
  title uses a fixed task-local label. The normal permission card therefore has a relevant
  subject instead of falling back to the raw report arguments. Existing view approval choices,
  permission rules and owner routing are unchanged.
- Runtime, Host and renderer schemas validate the command. Title and description have fixed maximum
  lengths. Invalid input or a missing window fails without opening a partial draft.
- Draft text is not included in service logs, command acknowledgements, or diagnostic bundles. On a
  window timeout or renderer rejection, the agent receives a bounded failure message without the
  draft.
- An ordinary Feedback dialog opened from Help or the command palette continues to start blank.
  Closing or replacing the agent draft clears its transient values; reopening the manual dialog
  does not restore prior task content.

## Verification

- App-control contract and registration tests: strict bounded draft schema, main-task/Host-only
  availability, existing view permission behavior, and bounded success/failure responses.
- Approval presentation tests: a specific local feedback draft action, title and explanation;
  a bounded redacted title with no description copied into the card or notification summary;
  malformed or absent title fallback; and unchanged read, view, task and settings actions.
- Runtime reminder tests: three authoritative completed failures, success reset, denial and
  cancellation exclusion, rejected-call exclusion, no recursive feedback reminders, one reminder
  per turn, Full/Compact tool availability, Minimal/no-Host exclusion, and unchanged consent text.
  Full-runtime tests execute the production Read handler against missing disposable files and
  capture actual model requests for Full/Compact and ordinary/streamed execution. Only the
  fourth request contains the trusted reminder, following three actual failed Reads. Native
  observer receipts retain a reminder-presence boolean, never outbound message text.
  Lifecycle tests cover zero-failure follow-ups and two failing turns for Full/Compact,
  ordinary/streamed execution, Minimal and missing Host capability; no stale reminder survives
  a turn boundary. A consent follow-up still reaches the normal approval and Host operation.
  Compaction regressions execute real failed Reads with clear, truncate and summary strategies,
  check provider versus recorded requests and a subsequent zero-failure turn, and reload the
  persisted session. Targeted microcompaction and rewind tests exercise the same recordable
  boundary while retaining the reminder in active request state.
- App-control Host tests: current workspace/session routing, invalid input rejection, no response
  body or title echo, and timeout behavior.
- Renderer app-control tests: a valid command opens the Feedback dialog with the supplied draft;
  invalid commands leave it unchanged.
- Feedback dialog behavior tests: agent draft is redacted before preview, redaction count is shown,
  manual entry still begins blank, and opening the dialog performs no request. Only clicking **Open
  issue in browser** calls `openExternal` with the final URL.

## Migration

This is an additive, transient UI operation. It creates no separate saved draft or feedback record.
Existing task data, workspace identities, and persisted feedback reactions are unchanged. Older
renderers reject an unknown command through the existing runtime schema boundary, and the tool
reports that the window could not apply it.
