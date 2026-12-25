# Inline prompt editing in the file editor

## Goal

Edit a selection of the open file by describing the change, without leaving the editor (Cursor's
Cmd+K). The model proposes a replacement for the selection; the user sees the change as a diff and
accepts or rejects it. Nothing is written until the user accepts, and accepting is one undoable
editor change of the unsaved draft (saving stays a separate step).

## Behavior

- **Entry points.** The file editor toolbar's **Edit with model** button and ⌥⌘K / Ctrl+Alt+K in
  the editor open the inline edit panel for the current selection (⌘K stays the app's Command
  Center). Without a selection, the current line is used.
- **Files that may contain secrets** (`isSecretFilePath`, `specs/tool-approvals.md`): the panel
  warns "This file may contain secrets. Send the selection and up to 60 lines around it to
  <model>." and Generate stays disabled until the user ticks it; nothing is sent before.
- **Panel.** A small dialog over the editor: the instruction field, the model it will use (the
  default model of the workspace, `IModelSelectionService.getView().preferredSelection`), **Generate**
  (Enter), then a unified diff of the selection against the proposal with **Accept** (⌘Enter) and
  **Reject** (Esc). Generating again replaces the proposal. While the model works, **Stop** cancels
  the request.
- **Model request.** One request through the workspace's agent
  (`IOrvletAgentService.generateWorkspaceText`, query source `inline_prompt_edit`, the same route
  `/fresh`, live artifacts and Mixture of Agents use), so provider selection, credentials, the
  privacy filter, cost recording and cancellation apply as for any model request. The request
  carries a fixed system instruction, the file's path, up to 60 lines before and after the
  selection as read-only context, the selection and the instruction (`buildInlineEditMessages`),
  at most 4,096 output tokens, 120-second deadline. The reply is the replacement text; one
  surrounding Markdown code fence is removed (`extractInlineEditReplacement`). An empty reply is
  reported and changes nothing.
- **Streaming.** The proposal streams into the panel while the model writes it: the request carries
  an `operationId` chosen by the renderer and `streamDeltas: true`; the agent streams the model
  response and sends `workspace/generateTextDelta` notifications (`{ operationId, delta }`) to its
  Host, which fires them on `IOrvletAgentService.onDynamicWorkspaceTextDelta({ operationId })` (the
  same dynamic-event path as change-review progress). The diff is computed from the final reply;
  Accept is enabled only then. **Stop** sends `workspace/cancelGenerateText` for that
  `operationId` (`IOrvletAgentService.cancelWorkspaceText`); the renderer never passes an
  `AbortSignal` across the RPC boundary. The Host registers a caller-chosen `operationId` before it
  starts the agent or syncs the config, so a Stop that arrives meanwhile ends the request before it
  is sent (AbortError); a Stop that arrives before the request at all is remembered for five
  minutes, on the Host and in the agent. Requests without `streamDeltas` are unchanged.
- **Safety.** Accept replaces exactly the captured range, and only when the draft is still the one
  the selection was taken from and the text in that range is unchanged (the selection filter's
  guard, `canReplaceFilterSelection`); otherwise it refuses with "The file changed since the edit
  was generated. Generate again." A proposal that would push the file over the editor's 2 MiB limit
  is refused. Workspace identity is `workspaceIdentity?.trim() || workspacePath`; a remote
  workspace asks its own Host.
- The feature is off when the workspace has no default model ("Choose a default model in Settings
  → Models to edit with a model.").

## Ownership

- `packages/ui/src/file-editor/inlinePromptEdit.ts`: pure helpers (messages, reply parsing, line
  diff for the preview).
- `packages/ui/src/file-editor/InlinePromptEditAction.tsx`: the button, the keyboard entry and the
  panel; it holds the captured selection and the proposal only while the panel is open.
- The draft store and the editor stay the owners of the text; the panel only calls
  `editor.replaceRange` after the guard.

## Verification

- `packages/ui/test/inlinePromptEdit.test.tsx` (jsdom): message building (context window, path,
  instruction), fence removal, the diff, and the real panel with a generate function answering
  from a scripted reply: Generate shows the diff, Accept replaces the captured range once and is
  undoable through the editor handle, Reject leaves the draft unchanged, and a draft edited after
  generation refuses to be replaced.
- `packages/services/test/workspaceTextCancel.test.ts` (built agent, fixture provider on
  127.0.0.1): a Stop sent while the agent starts, and one sent before the request, end the request
  as cancelled with no model request.
- `apps/orvlet-cli/packages/bootstrap/test/v4-inline-prompt-edit.test.ts` also sends the request
  with `streamDeltas` and an `operationId` and checks that the deltas arrive as notifications in
  order and join to the final text.
- `apps/orvlet-cli/packages/bootstrap/test/v4-inline-prompt-edit.test.ts`: the same messages sent
  through the real protocol agent's `workspace/generateText` to a scripted model on 127.0.0.1; the
  model receives the instruction, the selection and the surrounding context, and its fenced reply
  becomes the replacement.
