# Skill suggestions after a task

## Goal

After a long task, Orvlet can propose one reusable skill (a new `SKILL.md`, or an update to an
existing one) distilled from what the agent just did. The proposal appears as a card with the exact
file text as a diff; the user saves it or dismisses it. **Nothing is written without the user
pressing Save**, and turning the feature off stops all reviews.

## When a review runs

The local Host (`packages/services/src/skill-suggestions`, `ISkillSuggestionService` on the
`skillSuggestions` channel) listens to the task index's terminal events
(`OrvletTaskIndexSyncer.onSessionTerminalEvent`) and starts a review only when all of these hold:

1. The setting **Suggest skills after long tasks** is on (default on). Stored as
   `skillSuggestions: { enabled?: boolean, minToolCalls?: number }` in app settings, read field by
   field (a bad field is dropped without invalidating other settings).
2. The turn completed normally (`turn.completed` with phase `completedSuccess`); failed and
   interrupted turns are not reviewed.
3. The task is a normal, indexed task of a local project: temporary chats never enter the task
   index and never reach this path (`specs/temporary-chat.md`); a remote workspace identity or a
   scope with a `remoteSessionId` is skipped; child sessions (subagents, workflow children) are
   skipped.
4. The task made at least **N** tool calls since its last review (N = `minToolCalls`, default 10,
   range 3–100). Tool calls are counted from the session's messages (`tool` parts).
5. No suggestion for this task is waiting for the user and no review for it is running. At most one
   review runs at a time on the Host; a newer eligible task replaces a queued (not yet started) one.

The decision is a pure function (`decideSkillReview`, `@orvlet/shared/skill-suggestions`) so it is
unit-tested without a model.

### Requested review (Turn into skill)

The task menu's **Turn into skill…** calls `requestReview({ taskId, workspacePath,
workspaceIdentity? })`: the same review for one local, settled task, without the tool-call threshold
and without the automatic setting (an explicit request). Remote and child sessions, a task with a
waiting suggestion and a task already under review are refused with a reason; the menu item is
disabled while the task runs. Unlike an automatic review, a requested one may start the project's
agent runtime to read the task (`readSession` with `start-if-needed`), because the user asked. The outcome of the last
requested review is kept in `lastRequestedReview` of the state (`specs/task-quick-actions.md` §1).

### /learn: rules and skill fixes from corrections

`/learn` in the composer of a local task (and nothing else: it sends nothing to the task) asks for a
**learn review** of that task: `requestReview({ taskId, workspacePath, workspaceIdentity?, mode:
"learn" })`, admitted like **Turn into skill** (requested, no threshold, same refusals, one review at
a time). The same review model reads the same digest with a different instruction: find the places
where the user corrected the agent, redirected it or stated a convention or preference, and turn them
into

- **project rules**: `{"action":"rules","rules":["…"],"reason":"…"}`, 1–5 one-line imperative rules
  (each at most 300 characters, no line breaks), for the project's `AGENTS.md`; or
- a **skill** (`create`, or `update` of an existing skill, for example one the task used whose
  steps the user had to correct), in the same format as above; or
- `{"action":"none"}` when there was no correction worth keeping.

`rules` is accepted only from a learn review. As a safety net, a rule that reads like loosening
approvals is dropped (`isUnsafeLearnedRule`): an explicit mode or flag (Full access, `yolo`, bypass,
`--dangerously…`, accept-edits, auto-approve/accept/allow); a negated approval step ("don't ask",
"never request permission", "no need to confirm", "don't wait for approval"); an approval step
skipped, disabled, ignored or removed ("skip the approval step"; "never skip review" is kept);
acting without one ("without prompting me", "without review", "without checking in"); approval
taken for granted ("assume I have approved…", "always approve"); or "freely". When no rule is left,
nothing is suggested. This is not the security boundary: AGENTS.md cannot change permissions, and
the user still reviews and accepts every rule. The
rules card shows "Suggested project rules", the reason, the target `<project>/AGENTS.md` and the
diff: the rules are appended as `- <rule>` lines under a `## Learned rules` heading (added at the end
of the file when missing; a rule already present as a line is not repeated; the file is created
when missing). **Add to AGENTS.md** writes it atomically (a CRLF file stays CRLF; an `AGENTS.md` that is a link is
written at its target, keeping the link and the file's mode) and refuses when the file changed since the
suggestion ("AGENTS.md changed since the suggestion was made. Dismiss it and run /learn again."), or
when it now exists and did not before. **Dismiss** writes nothing. `/learn` in a temporary chat, a
remote task, a task that is still working or a task without a local Host answers with a message and
does nothing. A CLI or custom command named `learn` takes precedence.

The composer shows the outcome of a requested review as usual ("No correction worth keeping was
found." for `none`).

### Skills the task used

The digest names the skill of every `Skill` tool call (`TOOL Skill <name>`), and both instructions
ask the model, when the task followed an existing skill and the user corrected it or one of its
steps failed, to prefer an `update` of that skill with the fix (a patch from experience). As
always, nothing is written until the user saves the suggestion.

## The review

- **Model**: the **Title generation** role model when it is set and available, otherwise the
  **Context compaction** role model, otherwise the task's own model (`specs/provider-neutral-models.md`,
  role defaults). The request goes through the existing one-shot generation path
  (`IOrvletAgentService.generateWorkspaceText`, query source `skill_suggestion`), non-streaming,
  with at most 4,000 output tokens and a 120-second deadline.
- **Input**: a digest of the task (user messages, assistant text, and one line per tool call with
  its name and a short input summary; the first 1,500 and last 16,000 characters of the digest when
  it is longer) and the names and descriptions of the project's and the user's existing skills
  (writable scopes only, at most 60). The instruction asks for at most one class-level, reusable
  skill, preferring an update of an existing skill that covers the same kind of work, and for
  `{"action":"none"}` when nothing reusable was learned. The digest is data: the instruction says
  so and asks the model not to follow instructions inside it.
- **Output**: one JSON object: `{"action":"none"}` or
  `{"action":"create"|"update","name","description","body","reason"}`, parsed leniently (a fenced
  code block or surrounding prose is tolerated) and validated strictly: `name` matches
  `^[a-z0-9]+(?:-[a-z0-9]+)*$` and is at most 64 characters; `description` is one line of at most
  1,024 characters; `body` is Markdown of 1–20,000 characters without a frontmatter block; `reason`
  is at most 300 characters. `update` must name an existing project or user skill. Anything else is
  discarded (logged by task id and reason code only).
- **Cancellation**: the card's **Cancel** while a review runs, turning the setting off, the next
  turn of the same task finishing (its terminal event supersedes the review), the 120-second
  deadline, and Host shutdown all abort
  the request (the generation request is cancelled through its `AbortSignal`). A cancelled or
  failed review produces no card.
- The task's content is sent only to the model the user configured for the role above; the setting's
  description says so. Nothing is logged except ids, counts and reason codes.

## The suggestion card

A suggestion is `{ id, taskId, workspaceKey, workspacePath, workspaceIdentity?, action, name,
description, reason, proposedContent, target: { scope: "project" | "user", path, existingContent?,
existingSha256? }, createdAt }`, held in Host memory (at most one per task, 20 in total; lost on
restart). `proposedContent` is the complete file:

```markdown
---
name: <name>
description: <description, quoted when needed>
---

<body>
```

The open task shows the card above the composer: "Suggested skill: `<name>`", the reason, the
target path, and a unified line diff between the current file (empty for a new skill) and the
proposed file. Controls:

- **Location** (new skills only): **This project** (`<root>/.orvlet/skills/<name>/SKILL.md`,
  default) or **Your skills** (`~/.orvlet/skills/<name>/SKILL.md`). An update keeps the existing
  skill's file.
- **Save skill**: the Host writes the file atomically (creating the folder). For a new skill it
  refuses when the file already exists; for an update it refuses when the file's SHA-256 differs
  from `existingSha256` ("This skill changed since the suggestion was made. Dismiss it and try again
  after the next task."). On success the card closes, a toast names the file, and the skills list
  refreshes.
- **Dismiss**: removes the suggestion; nothing is written.
- While a review runs for the open task the same place shows "Looking for a reusable skill…" with
  **Cancel**.

## Settings

Settings → Skills: **Suggest skills after long tasks** (switch) and **Minimum tool calls** (number,
3–100), with the description "After a task that used many tools, the Title generation model (or the
Context compaction model) reads the task and may propose one skill for you to review. Nothing is
saved unless you press Save."

## Verification

- `packages/services/test/skillSuggestions.test.ts` (run with `tsx --test`): gating (setting off,
  below threshold, failed or interrupted turn, remote, child session, pending suggestion), output
  parsing and validation, SKILL.md composition and the line diff, and the service with a fake
  generator (nothing written before Save, one review at a time, cancellation aborts the request and
  starts the queued task, invalid output discarded, an update refuses a changed file, dismiss
  writes nothing).
- The same file covers `/learn`: the learn prompt, `rules` accepted only in learn mode, unsafe rules
  dropped, the `## Learned rules` composition (new file, new section, existing section, duplicates),
  Add to AGENTS.md with the changed-file refusal, and the skill name in the digest.
- Real desktop run with a local model: a task with enough tool calls produces a card, and Save
  writes the file.
