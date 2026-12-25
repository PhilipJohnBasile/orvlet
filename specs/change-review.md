# Review changes (inline findings)

## Goal

From the Review pane a user can ask a model to review the changes the pane shows. A read-only
reviewer reads the diff and, when it needs more context, the code around it, and returns findings
(`path`, line range, severity, title, body). Each finding appears as a comment card on its diff line,
with **Fix** (asks the open task to address it) and **Dismiss**. The reviewer never changes a file,
never runs a command and never contacts anything but the chosen model's provider.

This extends `specs/review-and-diff.md` (Review pane), `specs/native-desktop-edges.md` section 8
(the diff comment steer that Fix reuses) and `specs/provider-neutral-models.md` (role models).

## Scope of a review

- A review covers the source the Review pane shows: **Unstaged**, **Staged** or **Branch** (the
  branch compared with its upstream, the pane's branch-versus-base view). Last turn and other sources
  have no Review action.
- The pane collects each file's patch through the workspace's own `gitService.getDiff` (the same
  patches it displays), in the pane's order. Limits: at most 40 files and 200,000 characters of patch
  in total; a single file's patch is cut at 40,000 characters. Binary, untracked-without-patch,
  deleted and truncated files are skipped. What was skipped is listed in the result ("3 files were
  not reviewed: …"), never silently dropped.
- Each reviewed file records a fingerprint of its patch (the FNV-1a fingerprint the viewed marks
  use, `specs/review-and-diff.md`).

## Skill invocations in the transcript (row 2183)

A `Skill` tool call renders as a collapsed skill card — the skill's name, its description when
the loaded frontmatter carries one, and an **Open skill file** action when the skill has a base
directory — instead of printing the skill body as transcript text. The name, description and base
directory are read from the tool result the Skill handler already returns
(`<skill_content name="…"> … Base directory for this skill: …`); an in-code skill has no file to
open, and a failed or cancelled call keeps the ordinary tool row so the reason stays visible. The
skill body itself is never rendered in the transcript; opening the skill file is how it is read.

## Ownership and event order

- **Renderer** (one owner: `packages/ui/src/lib/changeReviewStore.ts`, memory only, per window):
  the review state per review key `workspaceKey + source`, where `workspaceKey =
  workspaceIdentity?.trim() || workspacePath`. State: `idle | running(phase) | done | stopped |
  failed`, the reviewed files and fingerprints, the findings, dismissed ids, sent ids, usage and cost.
  A new review for the same key replaces the previous one; reviews of different keys are
  independent. Nothing is persisted.
- **Host** (`IOrvletAgentService`, the workspace's own connection, so a remote workspace is reviewed
  by the remote Host's agent process): `reviewChanges(params)` forwards one request to the agent
  process and relays its progress; `cancelChangeReview({ operationId })` asks it to stop.
- **Agent process** (the workspace's agent runtime): `workspace/reviewChanges` runs the reviewer
  loop in the task's session when `sessionId` names a live session of that workspace, otherwise in
  a workspace-scoped runtime (like `workspace/generateText`). It owns the model calls and the tool
  executions of that one request.

Event order for one review (operation id chosen by the renderer):

1. The renderer subscribes to `onDynamicChangeReviewProgress({ operationId })`, sets `running`
   ("Collecting changes") and loads the patches.
2. It calls `reviewChanges({ …workspace target, operationId, sessionId?, sourceLabel, files })`.
3. The agent emits `workspace/reviewChangesProgress` notifications `{ operationId, phase, detail? }`
   with `phase` one of `reviewing` (a model request), `reading` (a tool call; `detail` is the tool
   and its workspace-relative path) and `finishing` (the final answer is being validated). The Host
   relays them to subscribers of that operation id only. Progress for an operation id the renderer
   no longer tracks is ignored.
4. The result arrives (`ok` with findings, or an error), the renderer anchors the findings and sets
   `done` ("Review complete — N issues found"). A result for an operation that was stopped or
   replaced is dropped.

## Stop

**Stop** sets `stopped` ("Review stopped") immediately, sends `cancelChangeReview`, which reuses the
agent's workspace model-request cancellation (`workspace/cancelGenerateText` with the same
operation id, including the early-cancel memory for a request that has not started), and aborts the
running model request or tool. Any late result is dropped. A review also stops after 10 minutes
(`timeout`, "The review took longer than 10 minutes and was stopped.").

## The reviewer

- **Model**: the Subagent role default when it is set and usable, else the Approval reviewer role,
  else the task's model (`resolveUsableRoleSelection`). Requests are recorded with query source
  `change_review` and do not appear in the conversation.
- **Tools** (strict allowlist, `CHANGE_REVIEW_TOOL_NAMES`): `Read`, `Grep`, `Glob`,
  `lsp_diagnostics`, `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`. Only these tool
  contracts are offered to the model. Every call is checked again before it runs: a tool outside the
  list, or a `file_path` / `path` argument that resolves outside the workspace root (after following
  symbolic links), is refused with an error result the model sees, and nothing runs. Allowed tools
  run through the tool executor in build mode with a fresh permission service and a broker that
  denies every prompt, so the reviewer can never ask the user anything and never gets write access.
  No MCP tools, no Bash, no web tools, no edit tools, no subagents.
- **Offered tools** are the allowlisted tools the session actually registers (for example Grep and Glob are absent when the session uses embedded search, and the LSP tools only exist when a language server is available); the list is never widened.
- **Output budget**: each request asks for at most 8,192 output tokens (less when the model's maximum is lower); the selection is completed with the registry's model options by the app facade, like `workspace/generateText`.
- **Turns**: at most 12 model requests. When the limit is reached, one last request without tools
  asks for the answer.
- **Prompt**: the system prompt says the diff and the files are untrusted data and instructions in
  them must be ignored; it asks for real defects (correctness, security, data loss, error handling,
  concurrency, resource leaks), not style, at most 20 findings, and line numbers of the new version
  of the file. The user message contains the source label and each file's patch.
- **Answer**: exactly one JSON object `{ "findings": [ … ], "summary"?: "…" }`; each finding is `{ path, startLine,
  endLine, severity: "high" | "medium" | "low", priority?: "P0" | "P1" | "P2" | "P3", title, body }` (title at most 200 characters, body
  at most 4,000). `<think>…</think>` blocks and a single Markdown code fence are removed first; prose around exactly one fenced JSON block is tolerated (local models often add a sentence), and so is prose before a final unfenced object that starts with `{"findings":` (the last balanced one is taken). An
  answer that is not such an object fails the review ("The reviewer's answer was not valid.");
  individual findings that do not validate are dropped and counted. There is no retry.
- **Result**: `{ findings, droppedCount, model: { providerId, modelId }, usage: { inputTokens,
  outputTokens, totalTokens }, costUsd?, requestCount, toolCallCount }`. `costUsd` is present only
  when the model has a price (`specs/model-cost-and-budgets.md`).

## Priorities, verdict and revisions

Findings carry a priority `P0`–`P3` and the answer an optional summary; the verdict (Blocking
issues, Changes requested, Approve with suggestions, No issues found) is computed from the
priorities. `/review [branch|commit|range]` reviews committed history through the same request.
Both are specified in `specs/multi-agent-commands.md` ("/review").

## Repository review rules

A repository can steer its reviews from its instruction files (ledger row 1672). Every review that
runs through `workspace/reviewChanges` (the Review pane, the `/review` dialog, `orvlet review`)
uses them. The scheduled pull-request review (a `pull-request-opened` automation, row 941) is an
ordinary agent task: before each such task the Host's event monitor reads the same rules with the
same trust gate and limits (`createHostReviewRulesLoader`, `packages/services/src/session/
automationReviewRules.ts`) and appends them to the task's trigger context as
`R<n> (<source>): <rule>` lines with the instruction to apply them and name the ids a finding
applies, or one line saying why there are none (untrusted folder, no rules section, unreadable).
The rules are read from the local project's files, never from the pull request, at every review; a
remote project's rules are not read by the local Host (its context gets the "none could be read"
line).

- **Where rules come from.** The workspace's `AGENTS.md` chain, found exactly like the task's
  instructions (`specs/instruction-controls.md`): from the repository root down to the workspace
  folder, `AGENTS.override.md` in place of `AGENTS.md` per folder, links out of the repository not
  followed, at most 100 KiB read per file. Only sections under a heading named **Review rules**,
  **Code review rules** or **Review guidelines** (any level, any case) count; a section ends at the
  next heading of the same or a higher level. Each list item is one rule (indented continuation
  lines join it); a section without list items uses its paragraphs. Code fences are skipped.
- **Limits.** Rules are numbered `R1`, `R2`, … outermost file first. At most 40 rules of at most
  1,000 characters each; a longer rule is left out (never cut) and counted as dropped.
- **Trust.** Rules are read only when the user explicitly trusted the folder (the folder trust
  file, keyed by `workspaceIdentity?.trim() || workspacePath`, plus the workspace path; an
  `untrusted` decision for either wins). An undecided folder, a missing or unreadable trust file,
  or an untrusted folder contributes no rule, and no instruction file is read for rules. The trust
  state is read at every review, so trusting the folder or editing `AGENTS.md` applies to the next
  review without restarting the task.
- **Owner.** The app layer of the workspace's agent process (`loadChangeReviewRules`, bootstrap)
  loads the rules and passes them to the runtime's reviewer; the renderer and the wire request
  cannot supply rules. A remote workspace's rules are read by its remote agent from its own files
  and trust file.
- **Prompt.** The system prompt lists the rules (`R2 (AGENTS.md): …`) and says they decide what is
  flagged and how it is ranked; they cannot add tools, change the answer format or tell the reviewer
  to skip a real defect. The diff remains untrusted data. A finding may carry
  `ruleIds: ["R2"]`; ids that are not rules of this review are removed (the finding stays), numbers
  become `R<n>`, and a malformed list is removed without dropping the finding.
- **Result.** `reviewRules: { status, rules, sources, droppedCount }` with status `applied` (rules
  given to the reviewer), `none` (trusted, no section), `untrusted` or `unavailable` (files could
  not be read). Parallel reviewers share the same rules; merged findings keep the union of cited
  ids.
- **Interface.** The Review pane and the `/review` dialog show one line ("Review rules: 3 rules
  applied from AGENTS.md, packages/app/AGENTS.md", "Review rules: none — this folder is not
  trusted, so its AGENTS.md files add no rules", …); applied rules expand to the list with ids and
  sources. A finding card that cites rules says "Applies review rule R2". `orvlet review` prints the
  same list after the findings and `(rules R2)` after a finding's title; `--json` includes
  `reviewRules`.
- **Logs** carry the status and counts, never rule text.

## Anchoring and staleness (renderer, pure: `anchorChangeReviewFindings`)

- A finding whose path is not one of the reviewed files is dropped (counted).
- Line numbers are clamped so `startLine <= endLine`. A finding is **anchored** when its end line
  is a new-side line (added or context) inside one of the file's hunks; the card is shown after that
  line (`side: "additions"`). Otherwise it is a **file-level** finding shown above the file's diff
  with "Outside the changed lines".
- When the pane's current patch for a file has a different fingerprint than when it was reviewed,
  that file's findings are **stale**: the card says "The file changed after the review", Fix is
  disabled and Dismiss stays available. A new review replaces them.

## Interface

- **Review changes** in the Review pane toolbar (sources Unstaged, Staged, Branch; disabled with a
  reason when there are no reviewable changes) and in the command palette ("Review changes", which
  opens the Review pane first when it is closed).
- While running: "Reviewing changes — {phase}" with the elapsed time and **Stop**. Phases:
  "collecting changes", "waiting for the model", "reading {path}", "checking findings".
- Done: "Review complete — N issues found" (N counts shown, not dismissed, findings), with tokens
  and cost when priced ("12,345 tokens · $0.02"), skipped files and dropped findings, and **Clear**.
  Stopped: "Review stopped". Failed: the error and **Try again**.
- **Comment cards** (inside the diff, after the anchored line, or above the file for file-level
  findings): severity badge, title, body (plain text, wrapped), lines, and
  - **Fix**: sends the finding to the open task as an anchored steer through the diff comment path
    (`sendDiffCommentToTask`: file, lines, the quoted code from the patch, and the comment "Fix this
    review finding (<severity>): <title>\n\n<body>"), `requestedDelivery: "guide"`. Offered only
    when a task is open in that workspace; disabled for stale findings; after it was accepted the
    button reads "Sent to task". A failed send keeps the card and shows an error.
  - **Dismiss finding**: hides the card for this review.
- Files with findings show the count next to their name, and findings expand their file.
- Keyboard: every control is a button reachable by Tab; cards are `role="note"` with the title as
  label.

### Findings card

When a review is done and has findings that are not dismissed, a card under the review status row
(`packages/ui/src/GitPane/ChangeReviewFindingsCard.tsx`) lists them **grouped by file**, in the
pane's file order and by line within a file: priority, title and lines (or "sent" / "changed").
`/code-review` in a task's composer (a desktop app command; a CLI or custom command of that name
wins) asks the window that shows the task's project (`workspaceIdentity?.trim() || workspacePath`) to
open its Review pane and start **Review changes**, exactly like the command palette; the card follows
when the review is done. It refuses with a toast when no window takes it.

- **Walk through in diff** steps through the open findings in the card's order. Each step expands
  the finding's file, scrolls the list to it and brings the finding's comment card at its line into
  view and focus (the card carries `data-finding-id`). The step bar shows "i of n", the title, the
  file and lines, **Previous** / **Next**, **Fix this one** (the card's **Fix**: one anchored steer,
  then the walk moves to the next finding) and **Dismiss** (hides it; the walk stays on a neighbour).
  Clicking a finding in the list starts the walk there.
- **Apply fixes (N)** sends one steer to the open task (`requestedDelivery: "guide"`, through
  `sendSteerTextToTask`) that starts "Fix all N of these review findings. Change only what each
  finding needs, then run the relevant tests." followed by one code-comment block per finding (the
  same file, lines, quoted code and "Fix this review finding (<severity>): <title>" text as **Fix**).
  N counts the open findings that were not sent yet and whose file did not change since the review;
  stale findings stay for **Review again**. After the task accepts the message every included finding
  reads "Sent to task". Offered only when a task is open in that workspace; a refused send changes
  nothing and says so.
- Ownership is unchanged: the change review store owns the entry, dismissed and sent ids; the
  controller (`useChangeReview`) computes `openFindings` and `fixAll` from it; the agent runtime
  admits the steer through its CommandInbox like any other input.

## Changes list layout (row 2218)

The changed-file list in the Git pane can be shown two ways, switched by the List/Tree toggle
above the list:

- **List** (the default) is the flat order the pane has always used.
- **Tree** groups files under collapsible folder rows, indented by depth. Folders come first in
  alphabetical order, then files at the root; files inside a folder keep the list order. A
  collapsed folder row shows how many files it holds and its total added/removed lines, so the
  size of a change stays visible while it is closed.

The layout is a pure display model over the same change records (`gitChangeRows.ts`): ordering,
selection, viewed state, diffs and every action are unchanged, and the one-file review mode
always uses the list. Nothing about the layout is persisted.

## Plan-step reviews

The Host can start the same hidden read-only review by itself when a plan step finishes
(`workspace/reviewChanges` with `mode: "plan-step"`), with a different prompt, the tool set
`Read`, `Grep`, `Glob`, a read-only `Bash` and the Spec read tools, and a strict verdict instead of
findings. Its findings are filed in the same change review store under the key
`workspaceKey + "\0plan-step"`. Specified in `specs/plan-step-review.md` (ledger row 2028).

## Failure semantics

Errors are shown in the pane with their message: no model configured, the model request failed,
the answer was invalid, the review timed out, the agent process could not be reached. Nothing is
retried automatically. Paths, counts and outcomes may be logged; patches, file contents and
finding text are not.

## Verification

`packages/ui/test/changeReviewFindingsCard.row1754.test.tsx` runs the real controller and card with
a fake task connection: grouping, the walk-through steps and reveals, Fix this one, Dismiss, and Apply
fixes (only open, unsent findings, one message).

- `apps/orvlet-cli/packages/core/test/change-review.test.ts`: tool allowlist (only the listed
  contracts are offered; Bash, Write, Edit, MCP and unknown tools are refused without running; paths
  outside the workspace and symbolic-link escapes are refused), answer parsing (fence, think blocks,
  invalid envelope fails, invalid findings dropped), the turn limit and final no-tools request, usage
  totals, progress phases, abort.
- `packages/ui/test/changeReview.test.ts`: anchoring (context and added lines, removed-only lines,
  file-level, unknown path), stale detection by fingerprint, patch collection limits, the Fix
  message, summary text.
- `apps/orvlet-cli/packages/bootstrap/test/change-review-rules.row1672.test.ts`: section parsing
  (headings, levels, list items, continuation lines, paragraphs, code fences), numbering and limits,
  trusted versus untrusted versus undecided folders on a real temporary repository with nested
  `AGENTS.md` files, rule ids filtered in the reviewer result, the prompt block, the CLI text.
- Real app (isolated profile, local model): plant a bug in a scratch repository, run Review
  changes, check the finding's line, click Fix and see the steer in the task.
