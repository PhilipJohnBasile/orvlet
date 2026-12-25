# Context checkpoint and rewind tools

## Goal

The agent can prune its own exploratory work from its context and keep a report of it, instead of
carrying every search result and failed attempt until compaction. Reference: OMP (oh-my-pi)
checkpoint/rewind tools. No code was copied.

## Tools

Registered for main tasks (not subagents or workflow actors), Full prompt profile only.

| Tool | Input | Result |
| --- | --- | --- |
| `ContextCheckpoint` | `label` (1–120 characters) | A checkpoint id (`ctx_<n>`) for the point right after this call. |
| `ContextRewind` | `checkpoint_id`, `report` (1–8,000 characters) | Schedules the rewind; it is applied before the agent's next model step. |

Both are `sideEffectScope: "session"`, low risk, never ask and are allowed in Plan mode: they change
only what the model sees, never files, the transcript, approvals or other session state.

## Semantics

- **Owner.** The task's CLI runtime owns the checkpoints (in memory, per runtime) and the pending
  rewind. The tools reach it through a narrow `contextRewindPort`.
- **Apply point.** A rewind is applied at the start of the next model step of the same turn, after
  pending runtime commands are drained and before microcompaction and automatic compaction, the
  same place those run. CommandInbox admission and its ordering are unchanged.
- **What is removed.** The model-context entries after the checkpoint's round (the assistant
  message that called `ContextCheckpoint` and all its tool results) and before the assistant
  message that called `ContextRewind`. Whole rounds only, so every remaining tool call keeps its
  result; the `ContextRewind` call and its result stay.
- **What replaces them.** One model-only user entry:
  `<context_rewind checkpoint="…" label="…" removed_messages="N">` with the agent's report, saying
  the work was removed at the agent's request and that files it changed stay changed. Attributes
  are escaped, and any `<context_rewind`, `</context_rewind` or `<context_rewind_refused` in the
  report is neutralized (`&lt;…`), so the report cannot close its block or forge another one.
- **The user's words are never removed.** A user-role message counts as the user's unless it is
  marked synthetic (`metadata.source` other than `real_user`); a message without metadata is the
  user's whatever it starts with. A tool result that carries the user's words is protected too:
  the runtime flags a tool result entry `userFeedback` when the call was denied by a permission
  decision (the user's denial reason, an ExitPlanMode or workflow refine answer) or the result
  carries artifact review feedback (`[Artifact review]`); as a second line of defense, results
  whose text reads like a user denial or review ("denied by the user", "The user reviewed …") are
  treated the same way.
- **Pairing is validated.** Before a rewind is applied, the planner checks that no removed tool
  result belongs to a kept tool call and no removed tool call has a kept result (for example a late
  result of the checkpoint's round that arrived after a reminder). Otherwise it refuses.
- **Refusals** (the report is not applied; a model-only notice says why, so the agent is never
  misled): the checkpoint is unknown, was already used, or is no longer in the context (for example
  after compaction or a checkpoint restore); a user message or a tool result carrying the user's
  feedback lies after the checkpoint; the rewind would separate a tool call from its result;
  nothing lies between the checkpoint and the rewind.
- **Transcript and persistence.** The transcript is not changed: it shows both tool calls, and the
  `ContextRewind` row shows the report. The rewind lives in the runtime's model context only; after
  the task's runtime is rebuilt (restart, cold resume), the full stored history is used again, so
  nothing is ever lost, only re-grown until the next compaction.
- Approval records, grants, permission prompts and file checkpoints are separate state and are never
  touched.

## Verification

`apps/orvlet-cli/packages/bootstrap/test/v4-context-rewind.test.ts`: through the real protocol agent
with a scripted model on 127.0.0.1, a turn that checkpoints, explores with several tool calls and
rewinds sends a next request without the exploration rounds, with the report, with every tool call
paired, and with the transcript unchanged; a rewind across a user message and an unknown checkpoint
are refused with a notice.
`apps/orvlet-cli/packages/core/test/context-rewind-plan.test.ts` (cases ported from the P7 review
probe): a denial reason in a tool result (by wording and by the runtime flag) and artifact review
feedback refuse the rewind; a metadata-less user message starting with `<` refuses it; a late
result interleaved after a reminder in the checkpoint's round refuses it; a report cannot close or
forge the block.

## History type ownership

The existing core `agent/message-history.ts` entrypoint retains the history state owner, clone functions, provenance handling and public exports. Its `message-history-types.ts` leaf defines the same type-only contracts and imports no runtime owner. Splitting these declarations does not change prefix counting, defensive copies, token usage, rewind protection or persistence.
