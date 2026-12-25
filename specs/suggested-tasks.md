# Suggested tasks

## Goal

While working, the agent often notices something worth doing that is outside the current request.
It can suggest it as a separate task. The suggestion appears as a chip under the turn; the user
starts it with one click or dismisses it. Nothing starts automatically.

## Tools

- `SuggestTask { title (1–80), prompt (1–8,000, must stand alone), reason (1–300) }` →
  `{ status: "suggested" | "unavailable" | "failed", suggestionId?, title, error? }`. The model text
  gives the suggestion id and says it starts only if the user presses Start task.
- `DismissSuggestedTask { suggestionId, reason? }` →
  `{ status: "dismissed" | "already_closed" | "not_found" | "unavailable" | "failed", suggestionId }`.
  Only an open suggestion of this task is withdrawn; one the user already started or dismissed stays.
- Both are low risk, no approval, side-effect scope `session`, permission id `session.suggestTask`.
  They are registered only for main sessions that have a suggested-task port (the protocol server
  gives every desktop session one); subagents, workflow children, the plain CLI and ACP do not offer
  them. They are not in Compact.

## Storage and routing

```text
SuggestTask → SuggestedTaskPort (bootstrap, per session)
  → requestClient("interaction/suggestTask", { requestId, sessionId, workspace, toolCallId, title, prompt, reason })
  Host (orvletAgentService): params validated; params.workspace must match this runtime's own workspace
  → TaskIndexRepo.addSuggestedTask(workspace key of the runtime, task id = sessionId)
  → workspace event { type: "workspace_task_annotations_changed", workspacePath, workspaceIdentity?, taskId }
```

- The Host stores suggestions in `task_suggestions` (migration `0008_task_annotations`) keyed by the
  task's workspace key (`workspaceIdentity?.trim() || workspacePath`), task id and suggestion id
  (`sug_<uuid>`). The model never chooses the workspace or the task.
- Idempotent per tool call: a replayed call with the same `toolCallId` returns the suggestion it
  already created.
- At most 5 open suggestions per task; the Host refuses more ("withdraw one first").
- Status moves only from `open` to `started` or `dismissed` (closed by `user` or `agent`); a closed
  suggestion never reopens, so a late agent withdrawal cannot undo the user's Start task.
- A Host that does not implement the methods answers `-32601`; the tools return `unavailable`.
  Other failures return `failed` with the error text. Nothing is retried silently.
- Deleting a task deletes its suggestions.

## Chips

- The conversation of a task reads its suggestions with `IOrvletTaskService.listTaskAnnotations`
  and re-reads on `workspace_task_annotations_changed` for that task.
- An open suggestion shows as a chip under the turn whose `SuggestTask` call created it: "Suggested
  task", the title, the reason, **Start task** and **Dismiss**. A started suggestion shows
  "Started" (no buttons); a dismissed one is hidden.
- **Start task** opens a new task in the same workspace (same workspace identity, never merged by
  path) with the suggestion's prompt and sends it, through the same path Quick Entry uses
  (`CreateTaskRequest { initialPrompt, submitInitialPrompt, targetWorkspace }`), then marks the
  suggestion `started` (`closeTaskSuggestion`). **Dismiss** marks it `dismissed`. A failed update
  shows an error toast; the chip stays as it was.
- Chips are shown in every transcript view (they are not transcript rows).

## Verification

- `apps/orvlet-cli/packages/core/test/session-annotation-tools.test.ts` (SuggestTask and
  DismissSuggestedTask part): handlers with a fake port
  (suggested, unavailable, failed, dismiss statuses), model text, registration gating.
- `packages/services/test/taskAnnotations.test.ts`: storage per workspace key, idempotent tool call,
  open limit, close transitions, delete cleanup, Host handler notifications.
- `packages/ui/test/suggestedTasks.test.ts`: chip state per turn.
