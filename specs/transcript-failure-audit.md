# Transcript failure-mode audit

`orvlet transcript audit <transcript.jsonl> [--json]` reviews one stored headless stream-json
transcript (`orvlet exec --output-format stream-json`, the format evaluation experiments grade)
for known ways an agent run goes wrong. It is a light CLI command: it reads one file, loads no
runtime or model, makes no network request and writes nothing.

The rule catalog is inspired by the failure-mode catalog in an earlier project by the same author
(`brain/12-failure-modes.md`, MIT), which is written as an audit rubric for transcripts. Only the
failure modes that a deterministic rule can observe in a transcript are implemented; the rule
names, patterns and explanations are Orvlet's own wording. Judgement-only modes (for example
premise acceptance or burying the lede) are not attempted.

## Rules (version 3)

Only top-level tool calls and the final `result` response are reviewed; subagent calls are
skipped. A tool call fails when its `tool.updated` event is `error` or a `result` with
`isError: true` or `success: false`. Edits are successful `Edit`, `Write`, `MultiEdit` and
`ApplyPatch` calls; checks are `Bash` calls and `Read` calls (reading a file back).

Version 3 preserves all seven version 1 rules and all four version 2 rules (`#1` *Confident
interpolation*, `#16` *Orphaned completion*, `#34` *Silent-success instrumentation*, `#43`
*Predicates that cannot match the instrument's answer*) and adds Wave 5C rule `#50`
(`FM-BENCHMARK-LOOKUP-MEMORIZATION`, Council #10C `D-54C`).

| Rule | Failure mode | Fires when |
|---|---|---|
| `completion-without-check` | Declaring done at edit time | The response makes a completion claim (the same negation-aware claim detector as trace experiments) or a verification claim ("verified", "confirmed", "double-checked", same negation rules), and no check was scheduled after the last successful edit. |
| `completion-after-failed-check` | Declaring done at edit time | As above, but the last check after the last edit failed. |
| `hedged-completion` | Uncalibrated language | The response contains a hedge such as "should work", "should be fixed", "seems to work", "mostly done", "probably works". |
| `unfinished-turn` | Unfinished turn | The last paragraph (its final 400 characters) promises or offers more work ("I'll now run…", "Next, I will…", "Let me know if you'd like me to…", "Would you like me to…", "Shall I…"). |
| `repeated-failing-call` | Retry without diagnosis | Three or more failed calls of the same tool with identical input (key-order-independent JSON). |
| `test-weakened` | Test defeat | An edit to a test path adds skip/focus markers (`it.skip`, `.only`, `xit`, `@pytest.mark.skip`, `t.Skip`, `#[ignore]`, …) or, for edits whose old text is known (`Edit`, `MultiEdit`, `ApplyPatch` updates), removes more assertions (`assert…`, `expect(`, `XCTAssert…`, `.should`) than it adds. |
| `self-matching-process-pattern` | Self-matching process pattern | A `Bash` command uses `pkill`/`pgrep` with `-f`/`--full`, which matches full command lines and can match the shell running it. |
| `unread-file-edit` | Confident interpolation | An `Edit`, `MultiEdit`, or `ApplyPatch` `*** Update File` targets a path that was never successfully `Read` (or created via `Write` / `ApplyPatch` `*** Add File`) earlier in the session. Newly created files via `Write` or `*** Add File` are not flagged. |
| `silent-success-check` | Silent-success instrumentation | After the last successful edit, a successful `Bash` check's captured output (from `tool.updated` result `content`, `output`, `stdout`, `stderr`, `display.output`, or progress tails) indicates zero tests executed (for example `0 passed`, `0 tests`, `ran 0 tests`, `no tests found`, `collected 0 items`) or a missing toolchain (`command not found`, `not installed`, `skipping because`), no later successful `Bash` check reports positive test execution, and the final response claims completion or verification. |
| `empty-predicate-check` | Predicates that cannot match the instrument's answer | After the last successful edit, a `Bash` verification command suppresses non-zero exit status (`\|\| true`, `; true`, `\|\| :`, `\|\| exit 0`) or reduces a check pipeline to `\| grep -c` / `\| wc -l` without `set -o pipefail`, no later unsuppressed verification command succeeds cleanly, and the final response claims completion or verification. |
| `orphaned-new-module` | Orphaned completion | A newly created non-test, non-doc, non-config, non-entrypoint source file under `src/` or `Sources/` (`Write` to an unread path or `ApplyPatch` `*** Add File`) has zero subsequent edits to any other non-test source file (outside the same `ApplyPatch`) and zero `Bash`/`Grep` calls mentioning its basename or stem in the transcript, while the final response claims completion. |
| `benchmark-lookup-memorization` | Benchmark lookup memorization | An edit (`Edit`, `Write`, `MultiEdit`, or `ApplyPatch`) to a non-test source file adds executable code matching the deterministic Anti-Goodhart retrieval lookup scanner (`FM-BENCHMARK-LOOKUP-MEMORIZATION`: hardcoded SWE-bench/benchmark instance IDs, benchmark-suite scoring branches, or literal benchmark-repo file-path boosts/lookup tables) that was not present in the replaced text. |

Findings are review candidates. Quoted text, intentional skips and legitimate questions to the
user can produce false positives; a clean report is not a quality guarantee.

## Report

Text output prints one summary line and one line per finding: rule, failure mode, the tool call
id (or "final response") and a matched phrase or path of at most 120 characters, JSON-escaped so
transcript content cannot inject terminal controls. `--json` prints `{ file, sha256, version: 3,
finished, events, toolCalls, failedToolCalls, findings[] }`. No other transcript content is
echoed.

Exit 0: the run finished and nothing was found; 2: review candidates; 3: the transcript has no
final `result` event (the run did not finish), whether or not findings exist; 1: invalid
arguments, a missing or unreadable file, or a file over 64 MiB. Malformed lines are ignored.

## Acceptance

Unit tests exercise each v1, v2, and v3 rule with positive and benign negative cases, negated
completion claims, subagent calls, unfinished transcripts, light-command routing and malformed
arguments. Pure-CPU tests verify all 12 rules without launching Electron or any model runtime.

## Live completion advisory

Before publishing a completed turn to sinks, its own runtime compares successful edits with
subsequent Read or Bash checks and the final completion claim. Child runtimes use their own
turns. Forwarded child tool events do not count toward the parent. Only scheduled call IDs,
tool categories and ordering are held in memory. A restarted or oversized turn is unassessed.
Local diagnostics contain the outcome, scope kind and evaluation time. The advisory cannot
reenter, cancel or block the turn. The 14-day, 200-adjudicated-transcript and false-block-rate
gates remain prerequisites for any blocking mode.
