# Desktop multi-repository migration workflow

## Scope

Run one user-authored refactoring goal across explicitly selected local Git repositories. The user
chooses each repository and records prerequisite relationships; Orvlet validates the graph and
shows the execution order before starting. This is a local desktop workflow, not a hosted service,
an automatic repository crawler, or a Git publication feature.

This specification covers the desktop project-authoring workflow only. The existing
[`specs/multi-repo-migration-pipeline.md`](multi-repo-migration-pipeline.md) defines the separate
`orvlet migrate` CLI contract, including its branch, check, commit, and resume behavior. This UI
workflow does not replace, modify, or dispatch through that CLI pipeline.

## Ownership and execution

- The current window's Local Host owns the pipeline and starts one ordinary Orvlet task in each
  selected repository through `IOrvletTaskService`.
- Every task keeps its own `workspacePath`, `workspaceIdentity`, task ID, provider selection,
  permission requests, and tool approvals. A path match never joins a remote task to a local one.
- The service is the sole owner of pipeline state. It persists the user goal, validated dependency
  graph, task references, and state transitions under the Orvlet data root with private file
  permissions and atomic replacement. Runner ownership uses a persisted expiring lease with a
  generation fence so two windows cannot admit the same next stage. It does not copy credentials or
  conversation transcripts into the pipeline record.
- Tasks start in topological order. A task is admitted only after all declared prerequisites
  succeed. Its prompt includes bounded final-response summaries from those completed prerequisite
  tasks. Summaries are JSON-serialized and delimiter-escaped as untrusted reference data. The
  authoritative migration goal, selected repository scope, and tool-approval constraints remain
  outside that data block. Scope instructions use static wording rather than interpolating repository
  names or paths; repository metadata and summaries cannot change instructions, expand scope, or
  change approvals.
  Independent branches are started one at a time in this first implementation.
- Each stage's task is created with `deferPersistenceUntilFirstPrompt`, like every other caller that
  creates a task and sends its first prompt itself: the production adapter writes the session's main
  record with that first prompt. Without it the first prompt fails with "FOREIGN KEY constraint
  failed" (found by the real-app run; fake task ports did not show it).
- Completion comes only from the task service's terminal outcome. Failed or stopped tasks block
  their descendants and preserve already completed work. The user can stop the pipeline, which
  stops its currently running task through the existing task service and does not start queued
  work.
- Restart recovery re-reads the persisted pipeline and task snapshots. It resumes only after
  verifying the active task's current state; it never blindly creates a replacement task for an
  existing stage. For a running task it subscribes to terminal outcomes and then re-reads the task
  snapshot, so completion between the first snapshot and event subscription is not lost. Event
  subscriptions are disposed on completion, Host cancellation, or snapshot failure. An ambiguous or
  missing task is shown as requiring user attention.
- When a Local Host is disposed, its runner releases the lease without stopping the ordinary agent
  task. A later Host reattaches from the persisted task identity and current snapshot.
- The dialog's draft belongs to the exact target identity (`workspaceIdentity?.trim() ||
  workspacePath`) and remote session ID. Changing either resets the unsaved goal and repository draft;
  asynchronous results from the previous target cannot be applied to the new draft.

## Validation and failure behavior

- Repository selection is local-only, canonicalized, and must resolve to an existing Git working
  tree. Duplicate roots and overlapping roots are rejected.
- Dependency references must name selected repositories. Cycles and empty goals are rejected before
  any task is created.
- Starting the reviewed plan is an explicit user action. Each task uses the currently configured
  local provider and the ordinary tool-approval path. The pipeline does not approve tools, change
  folder trust, commit, push, create pull requests, or bypass model setup.
- If task creation or prompt admission fails, the pipeline records the failing repository and does
  not launch descendants. If a task waits for a user interaction, the existing task interaction
  remains authoritative and downstream tasks remain queued.
- Progress is derived from persisted task transitions. No fixed percentage or synthetic running
  result is presented.

## Acceptance

Use disposable local Git repository fixtures and the production task-service adapter path to prove
repository validation, dependency ordering, upstream summary handoff, terminal success/failure and
stop behavior, persisted recovery without duplicate task creation, and preserved workspace identity
and approval routing. Separately report any real Electron or real-model run that is not executed.
