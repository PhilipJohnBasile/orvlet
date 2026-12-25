# Visual workflow editor

Users can draw reusable agent workflows (subagent steps, command steps, yes/no decisions and custom
guardrails) on a canvas in **Automations → Workflows**. The editor validates the drawing as it changes, previews it
on sample inputs, checks it with the workflow compiler, and saves it as an ordinary saved dynamic
workflow. Each save keeps the file it replaces as a version. Parity row 1502. Related:
`specs/dynamic-workflows.md` (the runtime, confirmation and actor permissions this builds on) and
`specs/scheduled-tasks.md` (scheduling, which this feature does not touch).

## One workflow format

A drawing is not a second workflow format. It compiles (`compileVisualWorkflowGraph`,
`packages/shared/src/visual-workflow/` (graph and validation, compile and read-back, preview, templates)) to the body of a `.dwf.ts` saved workflow under
`<project>/.orvlet/workflows/` (or `~/.orvlet/workflows/` for a global one). The existing analyzer,
confirmation graph, `startSavedWorkflow` command, journal, resume, run history and artifacts treat it
like any other saved workflow.

The graph is embedded at the end of the script as a comment, in this form:

```text
/* orvlet-workflow-graph
{ ...JSON... }
*/
```

A `*/` inside the JSON is written as `*\/`. The editor reads the graph back with
`readVisualWorkflowGraphFromScript`, which returns one of:

- `ok`: the script equals the compilation of the embedded graph exactly (after trailing whitespace).
- `no_graph`: the workflow was written as a script, by a person or by the model.
- `invalid_graph`: the embedded block does not parse or validate.
- `edited_outside`: the script was changed after it was drawn.

For the last three, the editor does not guess. It offers to replace the workflow with a new drawing.
Saving that replacement keeps the current file as a version.

### Graph contract (version 1)

| Node kind | Fields | Compiles to |
| --- | --- | --- |
| `agent` | `title`, `actor` (subagent name, unique), `role` (system prompt), `prompt`, optional `tools` | `phase(title)`, then `agent(actor, { system, tools }).ask<StepResult>(prompt)` |
| `command` | `title`, `command` (one program name), `args[]`, optional `timeoutSeconds` | `phase(title)`, then `world.run(command, args, { timeoutMs })`. Success means exit code 0. |
| `branch` (decision) | `title`, `source` (an earlier agent, command or guardrail step) | Takes its `yes` connections when `results[source].ok === true`, otherwise its `no` connections |
| `guardrail` | `title`, `input` (text with `{{steps.x}}`/`{{args.x}}`), `blockedTerms[]`, `requiredTerms[]`, optional `maxCharacters`, optional `caseSensitive` | `phase(title)`, then inline string checks on the resolved text, `results[id] = { ok, summary }`, `report({ guardrail, passed, violations })`, then its `yes` ("pass") connections when no rule is broken, otherwise its `no` ("fail") connections |

### Custom guardrails (v296 acceptance case)

A guardrail is a step with rules the user writes. It checks text built from run arguments (an input
guardrail, for example on the request) or from earlier step summaries (an output guardrail, for
example on what a subagent reports).

- **Rules.** The check fails when the text contains a blocked term, lacks a required term, or is
  longer than `maxCharacters` (UTF-16 code units). Terms match case-insensitively (`toLowerCase` on
  both sides) unless `caseSensitive` is true. Each broken rule yields one message, in the order
  blocked terms, required terms, length (`visualWorkflowGuardrailViolations`).
- **Deterministic and local.** The compiled check is plain string code (`includes`, `length`): no
  model is asked, no command starts, no regular expression is evaluated, and no network is used.
  It runs inside the workflow script, so it cannot be skipped by a subagent.
- **Result.** `summary` is `passed`, or `failed: the text <message>; <message>`. Later steps can read
  it with `{{steps.<id>}}`, and a decision can check it. The verdict is also published with
  `report()`, so it is journaled with the run. The run trace shows the guardrail as a phase and the
  steps it skipped as not run.
- **Connections.** Like a decision, every connection leaving a guardrail is labeled; the editor shows
  `yes` as "pass" and `no` as "fail". A guardrail with no "fail" connection ends that path when it
  fails. A guardrail with no connections at all is allowed (a final check).
- **Not an approval.** A guardrail only chooses which steps run. Tool calls in the steps it lets
  through still need the usual approvals, and a guardrail cannot grant or widen anything.
- **Compatibility.** Graphs without guardrails compile to exactly the same bytes as before guardrails
  existed (a test pins the template hashes), so earlier drawings still read back. A Host or desktop
  from before guardrails reads a guardrail drawing as `invalid_graph` and offers to replace it; it
  never runs a guardrail it does not understand, because the saved script is ordinary code.

How a graph runs:

- **Connections:** an edge `{ id, from, to, when? }` has `when` (`"yes"` or `"no"`) exactly when it
  leaves a decision.
- **Which steps run:** a step with no incoming connection starts the run. Any other step runs when at
  least one incoming connection was taken. Several connections leaving one step run their targets
  in order, and several arriving at one step join there.
- **Order:** steps run in a stable topological order (top to bottom, then left to right, then
  drawing order). The same drawing always compiles to the same bytes.
- **Results:** an agent step returns `{ ok, summary }`. A command step records
  `{ ok: exitCode === 0, summary }`, where `summary` is the exit code plus the tails of stdout and
  stderr.
- **Prompt references:** in a prompt, `{{steps.<id>}}` inserts that step's summary (or "(this step
  did not run)"), and `{{args.<name>}}` inserts a declared run argument. Other text is escaped
  literally: backticks, `${` and backslashes cannot inject code.
- **Return value:** the script returns `{ conclusion, ran, results }`.
- **Tools:** `tools` only narrows the task's tools. The generated script never asks for worktree
  isolation or Full access. Actor approvals follow the parent task exactly as described in
  `specs/dynamic-workflows.md`.

### Validation (`validateVisualWorkflowGraph`)

Saving is blocked, and the problem is listed in the editor (node outlined in red), for:

- an empty graph, or more than 100 steps;
- bad or duplicate step ids, missing titles, missing or duplicate subagent names, an empty task;
- more than 64 tools, or empty or over-long tool names;
- a command with whitespace in the program name;
- duplicate connection ids, a connection to a missing step, self-connections and duplicate
  connections;
- loops of any length, reported with the step titles that form them;
- a decision connection without `yes`/`no`, or a label on a plain connection;
- a decision with no outgoing connection;
- a decision source that is missing, is another decision, or does not run before the decision;
- `{{steps.x}}` naming a missing step, a decision, or a step that does not run before;
- `{{args.x}}` naming an argument the workflow does not declare;
- a guardrail with no text to check, with no rule at all, or with more than 32 blocked or 32
  required terms, an empty term or a term over 200 characters (the length limit must be 1 to
  1,000,000); its text's references follow the same rules as a task's.

`compileVisualWorkflowGraph` refuses an invalid graph (`VisualWorkflowGraphInvalidError`). The Host
runs the real analyzer again before writing (below), so a script that slips past the client checks
is still never saved.

## Editor (desktop)

- **Entry points:**
  - **New visual workflow** in the Workflows list opens a full page with project, name, description,
    a template picker, the canvas and the side panels. Only local projects are offered, as for the
    other whole-group actions.
  - Every workflow's detail page gains two tabs:
    - **Visual editor:** the same editor for that workflow.
    - **Versions:** kept versions, each with **View** and **Restore**.
- **Templates** (`VISUAL_WORKFLOW_TEMPLATES`) are local data: "Implement, test and fix" (proposes the
  `task` argument), "Review and triage" and "Guarded change" (an input guardrail on the request with
  a "fail" path that explains the refusal, and an output guardrail on the implementer's summary).
  Nothing is downloaded.
- **Canvas** (`@xyflow/react` through the existing `components/ai-elements` wrappers):
  - Add subagent, command, decision and guardrail steps. A guardrail's panel edits its text, blocked
    and required terms (one per line), length limit and case sensitivity.
  - Drag from a step's handle to connect two steps.
  - Select a step or connection to edit it in the side panel; the decision source is chosen there,
    and so is the yes/no label of a connection.
  - Delete with Backspace/Delete or the panel button.
- **Preview with sample inputs** (`previewVisualWorkflowGraph`):
  - You enter sample argument values and choose which steps succeed. The preview lists every step in
    run order, marks it as run or skipped (and which way each decision goes), and shows each task as
    the subagent would receive it with sample summaries.
  - Guardrails are not given an outcome: the preview evaluates their rules on the sample arguments
    and on sample results that the user can type for each subagent or command step (an empty field
    uses a placeholder). It shows the checked text, each broken rule, and which way it goes.
  - Nothing runs. No model is asked and no command starts.
  - A test checks the preview against the compiled script for every combination of outcomes, and for
    guardrails over 60 combinations of sample arguments and results (same steps run, same guardrail
    results and summaries, same reported verdicts, same prompts).
- **Check with the workflow compiler:** calls `workflows/check`. This runs the same analyzer, bounds
  and display as CreateWorkflow and the run confirmation, and the editor draws the resulting
  confirmation graph with `WorkflowTimeline`. That is exactly what the user will confirm when the
  workflow runs. Compiler diagnostics are listed with line and column.
- **Save, discard, cancel:**
  - **Save** sends `workflows/save` with the SHA-256 of the file the editor opened (null for a new
    workflow).
  - **Discard changes** returns the drawing to the last saved graph.
  - **Cancel** (new workflow) leaves without writing.
  - After a save, the detail page reloads, so the next save uses the new SHA-256.
- **Running:** saving never starts, confirms or schedules anything. Runs start from the page's
  existing **Run** button (`useSavedWorkflowLauncher` → `startSavedWorkflow`), and their traces appear
  in the existing **Run history** tab. The editor's step titles are the phase names, so a trace reads
  in the same terms as the drawing.

## Host methods (`workflows/*`, workspace level, no session)

Handlers live in `bootstrap/src/orvlet-protocol/saved-workflow-editor.ts`, with storage in
`core/src/tool/handlers/saved-workflows/versions.ts` and `editor-check.ts`. They ignore the server
context: they own no session, run, approval or automation state. A test enforces this with a context
that throws when read.

| Method | Params | Result |
| --- | --- | --- |
| `workflows/check` | `workspace`, `script` | `{ ok, display }`: the `create_workflow` display (bounded diagnostics, confirmation graph) |
| `workflows/save` | `workspace`, `name`, `scope?`, `meta`, `script`, `expectedSha256` (hex or null) | `{ ok, path, sha256, keptVersionId? }`, or `invalid_name`, `not_found`, `conflict` (`currentSha256`), `compile_failed` (with `display`), `parse_error`, `read_error` |
| `workflows/versions` | `workspace`, `name`, `scope?` | `{ ok, versions: [{ id, savedAt, sha256, description }] }`, newest first |
| `workflows/getVersion` | `workspace`, `name`, `scope?`, `versionId` | `{ ok, meta, script, sha256 }` |
| `workflows/restoreVersion` | `workspace`, `name`, `scope?`, `versionId`, `expectedSha256` | Same as save |

- `workflows/get` now also returns `sha256` of the whole file (optional, so older Hosts still parse).
  The editor refuses to save when it is missing.
- **Analyzer gate.** Save and restore run `checkSavedWorkflowScript` first and write nothing when it
  fails.
- **Optimistic writes.**
  - The file on disk must have exactly `expectedSha256`. A null value means the file must not exist.
  - Anything else is a `conflict`, and nothing is overwritten.
  - Identical bytes are a no-op.
- **Version history.**
  - Before a different file replaces the current one, the current bytes are written to
    `<.orvlet>/workflow-versions/<name>/<UTC yyyymmddThhmmssmmmZ>-<sha12>.dwf.ts`. That directory is
    beside the workflows directory, never inside it, so listing, resolving and starting saved
    workflows never see versions.
  - The newest 50 versions are kept.
  - Restore writes the version's bytes back through the same path, so the replaced file becomes a
    version too and a restore can be undone.
  - `workflows/updateMeta` (the Definition form) now writes through the same history.
- **Path safety.** Names pass `isValidSavedWorkflowName` before they become paths. Version ids must
  match the version-file pattern. All writes go through `writeFileGuarded` / `mkdirGuarded`
  (`specs/tool-approvals.md`).
- **Client.** The service methods are `checkSavedWorkflowScript`, `saveSavedWorkflowScript`,
  `listSavedWorkflowVersions`, `getSavedWorkflowVersion` and `restoreSavedWorkflowVersion` on
  `IOrvletAgentService`. They use the same carrier rules as the other saved-workflow methods, so
  remote workspaces write on their own Host.

## Ownership

- **Runs:** only the existing `startSavedWorkflow` command (and the model's tools) starts a
  workflow. The editor UI, the editor methods and the graph module do not reference the launcher,
  sessions, permission answers, the Full-access option, worktree isolation, automations or the
  scheduler. `tests/visual-workflow-editor.test.ts` checks this from the source.
- **Approvals:** a drawn workflow is confirmed and its actors ask for approval exactly like any other
  saved workflow, because it is one.
- **Scheduling:** remains with Automations and the cron utility process. Saving creates no automation.

## Verification

- **Executed:** see the row 1502 receipt
  (`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1502/README.md`) for the exact
  commands and results.
- **Electron acceptance:** `tests/fixtures/visual-workflow-editor-real-app.row1502.mjs`, and for
  guardrails `tests/fixtures/visual-workflow-guardrails-real-app.row1502.mjs`.
- **Tests:**
  - `tests/visual-workflow-graph.test.ts`: analyzer acceptance, round-trip, rejection,
    preview-versus-execution equivalence.
  - `tests/visual-workflow-editor.test.ts`: editing helpers and ownership.
  - `tests/visual-workflow-guardrails.test.ts`: guardrail validation, analyzer acceptance, round-trip,
    byte compatibility of graphs without guardrails, and preview-versus-execution equivalence.
  - `apps/orvlet-cli/packages/bootstrap/test/saved-workflow-editor-protocol.test.ts`: save, conflict,
    versions, restore and analyzer gate on a real directory.
