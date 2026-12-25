# Loaded skills after compaction (row 2209)

## Product rule

A compaction summarizes the transcript, including the Skill tool results that carried each loaded skill's
instructions. After a compaction the next model request carries the body of each skill the session had
loaded, so the agent keeps following the skill's later rules.

- **Which skills.** Every skill the Skill tool returned in this session, once per skill: loading a skill again
  replaces its earlier body and makes it the most recent. At most 50 skills are remembered.
- **Bounded.** Each body is cut to 5,000 tokens and all bodies together to 25,000 tokens, newest first. A cut
  body ends with `[Skill truncated to fit the budget after compaction; full file: <path>]`. A skill that no
  longer fits is only named with its file, so the agent can load it again.
- **Unloaded skills.** A skill the user turned off or removed (it is no longer in the task's skill catalog,
  see `specs/skill-catalog-idle-refresh.md`) is not restored.
- **Which compactions.** Summary compaction (manual, automatic, reactive) and the `truncate` strategy. The
  `clear` strategy is a deliberate fresh start and restores nothing.
- **Outside the transcript.** The bodies are a turn-local `post_compact_skills` reminder: added to the model
  requests that follow the compaction, never recorded in the session store, removed from the rewritten history
  by the next compaction (which restores them once more) so they never stack.

## State ownership

The runtime owns the loaded-skill records and a "restore pending" flag (`runtime/skill-reattach.ts`). The
Skill tool reports each body through `SkillRunPort.loaded`; the compaction commit sets the flag; the turn
loop consumes it before building the next request.

The records and the flag are also kept with the session as one session entry
(`runtime/loaded_skills`), written when a skill loads, when a compaction sets the flag and when the turn
loop consumes it, so a session reopened in a new process restores them on resume — including a compaction
whose next request had not happened yet. A persisted body keeps at most the characters a restoration can
use (the per-skill budget plus the marker character that keeps the truncation pointer faithful). The entry
is runtime-validated on restore; an invalid or unreadable entry restores nothing, as before this entry
existed. The restored attachment itself stays turn-local and is never stored. A session store that cannot
keep entries keeps the in-memory behavior only. Rewinding a session does not trim the records, as in memory
today.

## Acceptance scenario

1. A skill is loaded in turn 1; the session is compacted with a fake summarizing model.
2. The next request contains the skill body once, after the summary; the stored transcript never contains
   the restored attachment (the records entry is separate from the transcript).
3. A skill that was turned off between loading and compaction is absent; a skill loaded twice appears once
   with its latest body; an oversized body is truncated with a pointer; the total is bounded.
4. The session is compacted and closed before its next turn; reopened in a new runtime over the same store,
   its first request still contains the skill body once.

Tests: `apps/orvlet-cli/packages/core/test/skill-reattach-row2209.test.ts`. Not proven: a real model's behavior
after restoration.
