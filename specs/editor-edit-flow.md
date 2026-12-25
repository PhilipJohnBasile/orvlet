# Cross-file edit tracking and next steps (edit flow)

> Status: implemented for the file editor of local projects (manual saves, open-file external changes and
> agent edits to any project file).

## Goal

Orvlet follows the changes the user makes by hand across several files of a project and turns them
into help without being asked for it: after edits to two or more files, the file editor shows what
was changed, the model infers what the user is doing and which steps remain (other functions or
files to update, a test to add, a command to run), and one click hands the whole picture (the
inferred intent, the steps and the actual diffs) to the side pane's task so the agent continues the
change. Nothing is sent to a model until the user turned AI completions on or pressed **Suggest next
steps**.

## Ownership and event order

```
FileEditor save succeeded ──record(workspaceKey, { path, previous, saved })──▶ useEditFlowStore
  (renderer, this window; the single owner of tracked edits and the last synthesis per workspace)
        │ files ≥ 2 and AI completions on (the user already sends code to that model): 2 s after
        │ the last recorded save; or the user presses Suggest next steps
        ▼
IEditorCompletionService.synthesizeEditFlow({ requestId, workspace, files: [{ path, diff }],
                                              dependents, remoteConsentProviderId? })
  Local Host: model resolution, consent, prompt, one chat request (generateWorkspaceText), parsing
        │
        ▼
EditFlowPanel (file editor): intent, steps; Continue with agent → sendSteerTextToTask(side pane task)
```

- **Tracking.** Each save in the file editor records the file with the text before its first
  tracked save (its base) and its latest saved text. A file whose saved text equals its base again
  is dropped. At most 10 files per workspace (the oldest is dropped) and files up to 256 KiB; larger
  files are not tracked. Saves in this window's file editor are recorded as saves. Disk changes to a file that is open and
  clean in this window's file editor, made by an agent or another local application, are tracked through
  the watcher of `specs/editor-edit-flow-external-file-changes-v153.md`. Successful agent edits to files
  that are not open are tracked from the diff the tool call reported
  (`specs/editor-edit-flow-agent-edits.md`, which defines the bounded prior-text source). Changes made by
  other applications to files that are not open are not tracked. Tracking is per completed save or
  completed tool call (not per keystroke). Tracking lives in renderer memory and ends with the window or
  **Clear**.
  Workspaces never share tracking: the key is
  `workspaceIdentity?.trim() || workspacePath`; remote workspaces are not tracked.
- **Files that are never tracked** (checked before a save is recorded, and again by the Host for
  every request). The renderer first refuses a path for which `isSecretFilePath` is true. It then asks
  the Local Host (`IEditorCompletionService.checkEditFlowPaths`), which resolves each path's real path
  (following symbolic links) and refuses it when the path or its real path is not inside the
  project's real root, when `isSecretFilePath` is true for the path or its real path, when the file
  has more than one hard link (anywhere, `node_modules` included: unlike the agent's Read, these
  features never need to read installed packages), or when it is not a regular file. Only a path the Host accepted
  is recorded, under the relative path the Host returned (its real path relative to the project's
  real root). A failed check records nothing. Checks of one workspace run one after another, so
  saves are recorded in the order they happened.
- **Bounds across projects.** The tracker keeps at most 5 projects; recording a save for a sixth
  drops the project whose last save is oldest. Closing a project's tab in this window (the project
  is no longer among the window's workspace tabs) drops its tracking and its next-edit locations;
  closing the last one drops everything (only the empty list before the window's first tabs are
  restored is ignored).
- **Guest edits are not the host's edits.** A file the host co-edited with a sharing-session guest
  (`specs/collab-coediting.md`, "Who wrote what") is recorded with `guest: true` when any of its
  text since the file's base came from the guest. Such a file is never part of an automatic
  synthesis; the panel names it "(includes guest edits)" and leaves it out of **Suggest next steps**
  and **Continue with agent** unless the host ticks **Include files with guest edits**. When included,
  its diff is labelled in the request (`files[].guest: true`) and, in the message to the agent, wrapped
  as untrusted text (`wrapUntrustedText("collab_guest", …)`) after the line "This file includes text
  typed by a guest of a live sharing session, not by me:".
- **Revision.** Every recorded save bumps the workspace's revision. A synthesis carries the
  revision it was made for; an answer for an older revision is dropped, and a synthesis that is
  running when a newer save arrives is cancelled.
- **Automatic synthesis** happens only while **AI completions** is on and the current model is
  local or the user already allowed that provider for completions (`specs/inline-tab-completion.md`,
  "Settings"), at most once per revision, 2 s after the last recorded save, and only for two or more
  files. Otherwise the panel offers **Suggest next steps**; for a remote provider the user has not
  allowed, pressing it first asks "Send your edits to <provider>?" and remembers the answer in the
  same per-provider consent list.

## Diffs (`renderFileEditDiff`, pure)

For each tracked file: a unified diff of base and latest (the common first and last lines trimmed,
2 lines of context, `@@ -a,b +c,d @@` headers, `-`/`+`/space prefixes), with the file's path
relative to the project folder as `--- a/<path>` / `+++ b/<path>`. At most 4,000 characters per file
(a longer diff is cut at a line and ends with `… (diff shortened)`), 16,000 in all.

## Host operation `synthesizeEditFlow` (`IEditorCompletionService`, channel `editor-completions`)

- Request (runtime-validated, `packages/shared/src/editorEditFlow.ts`): `requestId`, `workspacePath`,
  `workspaceIdentity?`, `files` 1–10 of `{ path (relative, "/" separators, no `..`, ≤ 512), diff
  (1–4,000) }`, `dependents` ≤ 20 of `{ path, line, symbol }` (the pending next-edit locations of
  `specs/next-edit-suggestions.md`, when there are any), `remoteConsentProviderId?`.
- Results: `{ status: "ok", intent (≤ 300 chars), steps: [{ title ≤ 200, detail? ≤ 500, path? ≤ 512
  }] 1–6, providerId, modelId, latencyMs }`, `{ status: "empty", latencyMs }` (no usable answer),
  `{ status: "cancelled" }`, `{ status: "unavailable" | "needs-consent" | "failed", message }`.
- One `generateWorkspaceText` call, `querySource: "editor_edit_flow"`, `maxOutputTokens` 800, a 30 s
  deadline, the request's abort signal, no retry. The prompt gives the diffs and the dependents and
  asks for a JSON object `{ "intent": "...", "steps": [{ "title": "...", "detail": "...", "path":
  "..." }] }` describing the change the developer is making and at most 6 concrete remaining steps
  (not steps they already did), with nothing else in the answer.
- Parsing (`parseEditFlow`, pure): the first JSON object in the answer (a surrounding code fence is
  removed); when the answer ends inside that object with only its closing brackets missing (outside
  any string), exactly those brackets are appended before parsing, and nothing else is repaired; an
  answer without an intent or without steps is `empty`; strings are trimmed and cut to
  the limits; a step path that is absolute or contains `..` is dropped (the step is kept).
- Consent works as for completions: a provider whose endpoint is not on this Mac or the local network
  is refused unless the request names it in `remoteConsentProviderId`.
- **Secret and outside files.** The request schema refuses any `files[].path` or `dependents[].path`
  for which `isSecretFilePath` is true. Before anything is sent, the Host runs the same check as
  `checkEditFlowPaths` on every `files[].path` (real path inside the project's real root, no secret
  name on the path or the real path, no hard-linked file, a regular file); one refused path fails the
  whole request with "A tracked file is outside the project or may contain secrets." and nothing is
  sent to the model.

## Host operation `checkEditFlowPaths`

`{ workspacePath, workspaceIdentity?, paths: string[1–10] (absolute) }` → `{ accepted: [{ path,
relativePath }], refused: [{ path, reason }] }`. Local Host only; a remote workspace identity refuses
every path ("Remote projects are not tracked."). Reads only file metadata (`realpath`, `lstat`,
`stat`), never file content.

## Interface: the edit flow panel (in the file editor, above the status row)

- Shown while the workspace has two or more tracked files: "You changed N files: a.ts, b.ts and
  K more" with **Suggest next steps** (or "Finding next steps…" while running), **Clear**.
- With a synthesis: the intent as one sentence and the steps as a numbered list (a step with a path
  shows the file name; clicking it opens the file), **Continue with agent** and **Copy prompt**.
- **Continue with agent** sends one message to the side pane's task of this project
  (`sendSteerTextToTask`, like "Fix with agent", with the workspace's identity and remote session id
  when it has one): "Continue the change I started by hand across these files." followed by the
  intent, the numbered steps and the diffs in a `diff` code block. The diffs are those of the
  tracked files only, which already passed the checks above; the message contains nothing else. It is
  disabled with "Open a task of this project in the side pane first." when there is no task. After
  it was accepted the panel says "Sent to the task." The tracked edits stay until **Clear**.
- Errors show once in the panel ("Could not suggest next steps: …"); nothing is retried.

## Verification

- `tests/editor-edit-flow.test.ts`: `renderFileEditDiff` (headers, context, limits), request
  validation, the prompt (diffs, dependents), `parseEditFlow` (fences, limits, unsafe paths, empty),
  the prompt sent to the agent.
- `packages/services/test/editorCompletionService.test.ts`: `synthesizeEditFlow` with a fake text
  generator (consent, parsing, cancellation, timeout without retry).
- `packages/services/test/editFlowPaths.test.ts`: `checkEditFlowPaths` and `synthesizeEditFlow` on a
  real temporary project: a `.env`, a key file, a symbolic link to a file outside the project, a
  symbolic link inside the project to `.env`, a hard-linked file and a folder are refused, a normal
  file is accepted with its real relative path, and a request naming a refused file sends nothing.
- `packages/ui/test/editFlowStore.test.tsx` also checks that a refused path is never recorded, the
  5-project bound, clearing on project close, and exactly what **Continue with agent** sends.
- `packages/ui/test/editFlowStore.test.tsx`: tracking (base kept across saves, reverted files dropped,
  10-file and size limits, workspaces kept apart, revisions), stale synthesis answers dropped, the
  automatic-synthesis rule, and the rendered panel (files listed, the request with the diffs, steps
  shown, a step opens its file, Continue disabled without a task, automatic synthesis after the pause).
- `packages/ui/test/agentEditFlowTracking.row1245.test.tsx`: agent edits to files that are not open.
  UI suites that import `@/` need `--tsconfig packages/ui/tsconfig.json`.
- Real app: `pnpm exec tsx scripts/verify-editor-agent-flow.mjs` uses a scripted model on
  `127.0.0.1`. A manual save of one file, the task's Write to the open, clean second file and the
  task's Edit of a third file that is not open (specs/editor-edit-flow-agent-edits.md) are all
  tracked ("You changed 3 files"). **Suggest next steps** shows the model's intent and steps.
  **Continue with agent** sends all three diffs to the task. The watcher records the external text but
  leaves the clean editor buffer unchanged, as the external-changes supplement says. With
  `ORVLET_ACCEPT_REAL_MODEL_PORT=<port>` the same run sends the synthesis to a real local model
  served by `llama-server` at its default reasoning settings (two manual saves; no agent turn). Before the synthesis, the run configures that model through Settings → Model providers → Fetch models.
- Reasoning: a reasoning model can spend the whole 800-token output budget thinking and answer
  with no JSON. Qwen3.5-4B on llama-server with its default reasoning did this, and the panel said
  "No next steps were found for these edits." `synthesizeEditFlow` therefore asks for
  `reasoningLevel: "disabled"` in the selection options when the selected model's registry option
  spec offers that level. A model that Fetch models configured from a reasoning-capable llama.cpp,
  MLX or Ollama server offers `disabled`/`enabled`. The level is not changed for models without it,
  and edit suggestions and completions keep the user's level.

## Inline next-action preview

The local file editor projects the first current edit-flow step beside the caret after a successful
synthesis. It labels the content "Suggested next action", shows the model's title and detail, and
can open a step's file only after an explicit click and a fresh Host path check. This is a preview
of an inferred action, not an edit patch, command execution or automatic task submission. It does
not start another model request or grant consent. The existing synthesis remains the single owner.

Only a tracked file whose draft exactly matches its last saved text may show the preview. A new
save/revision, changed draft, completed handoff, guest-containing tracked set, selected text or a
higher-priority completion hides it. Dismissal lasts for that request. The source is keyed by
`workspaceIdentity?.trim() || workspacePath`; remote editors do not install it. Before and after
an asynchronous path check, navigation verifies that the same request/revision and unchanged
draft remain current. Untrusted suggested paths containing traversal, absolute paths, Windows
separators or secret-file names cannot be opened. Path-check errors leave the editor unchanged.
