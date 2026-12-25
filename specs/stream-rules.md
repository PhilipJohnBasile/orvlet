# Stream rules

## Goal

A stream rule watches the text a model streams in a task. When the text matches the rule's
pattern (for example `TODO: implement`), Orvlet stops that model request, discards its partial
output and asks the model again with a correction the rule supplies ("Don't leave TODOs; implement
it."). It is bounded per turn and announced with a small notice in the turn.

Rules only add a correction message. They never approve, deny or change permissions, tools or
the model.

## Rules and where they live

```ts
interface StreamRule {
  id: string;          // 1–64 characters: a-z, 0-9, "-"; unique within a file
  name?: string;       // shown in the notice; defaults to the id; at most 64 characters
  match: "phrase" | "regex";
  pattern: string;     // 1–200 characters
  correction: string;  // 1–2,000 characters, sent to the model
  enabled?: boolean;   // default true
}
interface StreamRulesFile {
  version: 1;
  maxRetriesPerTurn?: number; // 1–5, default 2
  rules: StreamRule[];        // at most 32
}
```

- **User rules**: `<storage root>/stream-rules.json` (`~/.orvlet/stream-rules.json` with the
  default storage root). Edited in Settings → **Agent behavior** → **Stream rules**.
- **Project rules**: `<project>/.orvlet/stream-rules.json`, edited in the same place for the
  active local project. They apply only while the folder is trusted
  (`isFolderTrustedForAutomation`, the rule that gates project hooks, `specs/tool-approvals.md`
  "Folder trust"); in an untrusted or undecided folder they are ignored and the settings page says
  so. A project rule and a user rule with the same id both apply.
- `maxRetriesPerTurn` is taken from the user file; a project file cannot raise it.
- The user file may also hold `loopMonitor` (`specs/loop-monitor.md`), edited in the same page; a
  project file's `loopMonitor` is ignored. It is not a rule and does not count against the rule
  budget.
- Both files are validated with `@orvlet/shared/stream-rules`. An invalid rule is dropped (logged
  by id and reason, never its text); an unreadable or invalid file contributes no rules.
- The agent reads the files when the task's runtime starts (a new task, or a task opened again),
  like agent profiles; a running task keeps the rules it started with. Saving in Settings rebuilds
  the prewarmed new-task drafts of local workspaces (`invalidateLocalDraftRuntimes`), so the next
  new task uses the saved rules.
- Remote workspaces read the files of the Host that runs them.

## Matching

- `phrase`: the literal text, ignoring case.
- `regex`: a JavaScript regular expression, compiled with the flags `iu`. A pattern is refused when
  it does not compile, is longer than 200 characters, uses a backreference (`\1`, `\k<…>`), or
  nests a quantifier inside a quantified group (for example `(a+)+`, `(a*)*`, `(.{1,9})+`), which
  could make matching slow.
- Only the assistant's visible text is watched: not reasoning, tool call arguments or tool
  results. After each streamed text delta the rules are tested against the text since the last
  check plus the 256 characters before it, so a match may span deltas but at most 256 characters
  of earlier text. The first matching rule (user rules first, then project rules, each in file
  order) fires.
- Only the task's main agent is watched. Subagents, workflow actors, title generation,
  compaction and other auxiliary requests are not.

## When a rule fires

```text
text delta → match → rule budget left?
   no  → keep streaming unchanged (no more interruptions this turn)
   yes → abort this model request (the turn's own abort signal is untouched)
       → cancel tool calls the stream started (only read-only tools run during a stream)
       → close the assistant message as discarded (no text part, not in the model's history)
       → StreamRuleFired event { ruleId, ruleName, source, attempt, maxRetries, excerpt }
       → add the correction as a system reminder to this turn's following requests
       → repeat the model step from its start
```

- "From before the match" means from the start of the model step: nothing the discarded request
  produced is kept, so the matched text is never shown as an answer or sent back to the model.
- The correction reminder reads: `Stream rule "<name>": <correction>` and stays in the requests
  of the rest of the turn (not later turns).
- At most `maxRetriesPerTurn` firings per turn across all rules. Usage of the discarded request is
  recorded like any other request (it counts toward cost and budgets).
- A user **Stop** during the retried request stops the turn as usual.

## Notice

The projection turns `stream_rule_fired` into a timeline marker in the turn's work lane:
"Stream rule “<name>” matched; retrying (1 of 2)". Like the model fallback notice it exists only
as a live event: after a reload the transcript shows the answer that was kept, without the notice.
The discarded streaming text row is removed when the event arrives.

## Verification

- `tests/stream-rules.test.ts`: file validation, the refused regex forms, phrase
  and regex matching, the 256-character window, rule order and project rules gated by trust.
- `apps/orvlet-cli/packages/bootstrap/test/agent-customization-e2e.test.ts`: a real Orvlet
  protocol agent against a scripted model server: the first request streams `TODO: implement`,
  the request is retried with the correction, the second answer is kept, the notice appears, and
  the budget stops retries after `maxRetriesPerTurn`.
- Real app: a user rule fires on a fake model's `TODO: implement` and the notice is shown.
