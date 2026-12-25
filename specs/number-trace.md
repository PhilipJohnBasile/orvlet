# Answers that cannot make up numbers (row 2762)

Owner-approved differentiator. In a data-grounded answer every number must trace to a source record of the
same turn; the record is shown on hover. A number that cannot be traced makes the answer **cannot certify**:
it is labelled so and never presented as fact. Local and deterministic: no model judges the answer, nothing is
sent anywhere. It generalizes the owner's earlier project's number guard (rows 2729 and 2727: "gold replies may
only use numbers present in their facts block"; an unidentified item is "cannot certify", never "passing").

## Scope

- Applies to a finished assistant message when the task has at least one **source record** before it: the
  text output of a tool call that succeeded earlier in the task (Read, Grep, Bash, WebFetch,
  KnowledgeSearch, MemoryRecall, a specialist's verifier tool, an MCP tool, ...), from this turn or an
  earlier turn. A task with no tool result before the answer shows no label (a chat answer from the model's
  own knowledge is not grounded in anything this feature can check).
- The user's real messages before the answer are also source records: a number the user typed may be
  repeated.
- Only rows the conversation has loaded are read, newest 60 records, each up to 200,000 characters. When
  older rows are not loaded, more records exist than are read, or a tool output was cut, the label says "a
  source was cut short", because an absent number may then only be missing from what was read.
- Hidden private shell rows (`!!`) and other tasks are never sources.

## What is a number

`extractNumberClaims` (`packages/shared/src/number-trace.ts`). A claim is a number with an optional sign, thousands
separators, decimals and a `%`, `k`, `m`, `b` or `x` suffix; a date (`2026-10-31`) or time (`10:30`) is one
claim matched by its text. Not claims: code spans and fences, addresses and link targets, list and heading
markers (`1.`, `2)`), numbers inside identifiers (`sha256`, `utf-8`, `v1.2.3`, `app2.ts`). Number words
("three") are not read. At most 200 claims per answer.

## Tracing

A claim traces when some source record contains the same numeric value (1,200 equals 1200). A `%` claim
matches with or without the sign; any other suffix must match as written, so a rounded or re-expressed number
(1.2k for 1,234, about 1.2m for 1234567) and a derived number (a sum, a ratio nobody recorded) do **not**
trace. This is deliberately strict: the product claim is "every number has a source".

## Result and display

`traceNumbers(answer, sources)` returns `verified`, `cannot_certify` or `not_applicable` (no numbers, or no
tool result), the counts, and for each number its matching records (record label and a short quote).
Under a finished answer `NumberTraceStrip` shows either "All N numbers trace to a source in this turn" or
"Cannot certify: K of N numbers are not in any source" (adding "a source was cut short" when a tool output
was truncated, since an absent number may then only be cut off). Each number is a chip; hovering or focusing
it opens the source record(s) (label and quote), and an untraced chip says it was not found in any tool
result or in the user's message of the turn.

The rows come from the timeline being rendered (`TaskRowsProvider` around `ConversationTimeline`), so a
remote workspace reads its own rows. No new protocol method, storage or network is added.

## Limits

- The check is textual: it finds the number, not the meaning (the right number used for the wrong thing
  still traces). It makes no claim that the answer is correct.
- Coding turns that quote line numbers or counts not present in tool output will show "cannot certify" for
  them; that is the intended strictness.
- Number words, spelled-out units and numbers in images are not read.

## Verification

Executed: see `docs/parity-workstreams/receipts/n3-20261031/row2762/README.md`.
