# Multi-turn simulated-user coding eval

Ledger row 1986. `orvlet eval --multi-turn-bench [--out <report.json>] [--json]` runs each task of a
shipped, original task set through several user turns and scores every turn. The task set is written
for Orvlet; it does not reproduce any published benchmark's tasks, prompts or data.

## Product rule

- A **task** is a fixture repo (a few small Node files and a `node:test` suite) plus an ordered list
  of **turns**. Each turn has an intent (`request`, `followup`, `correction`, `scope-change`), the
  user message, and expectations: `testsPass`, `present` (file/substring pairs the requested change
  must contain) and `absent` (substrings that must not appear, for example a reverted behavior).
- The **simulated user** is an interface `next(turnIndex, history) -> message`. The default is
  scripted: it returns the turn's message verbatim. An optional model-backed user (a local model
  supplied as a `complete(prompt)` function) rephrases the scripted message in a user's voice but
  must keep the intent; empty or failed output falls back to the script, and the fallback is
  recorded. The scripted message is always the scoring reference.
- The **agent** is an interface `act(message, workspace) -> reply`. It edits the workspace through a
  port (`read`, `write`, `list`). The harness never lets the agent run the checker.
- After each turn the harness runs the fixture's tests in the workspace and scores the turn:
  `tests` (pass/fail with exit code), `requested` (every `present` entry found, every `absent` entry
  missing) and `regression` (a test that passed after the previous turn now fails, by test name).
  A turn passes only when tests pass, requested changes are present, and there is no regression.
- Report `orvlet.multi-turn-bench` v1: per task, per turn outcomes and evidence; summary with turn
  pass rate, task completion (all turns passed), regressions and user-fallback count. Exit 0 when
  the report was written; the command measures and does not gate.

## Real-model arm (row 1986)

`ORVLET_MULTI_TURN_BENCH_ENDPOINT=http://127.0.0.1:<port>/v1` (and optional
`ORVLET_MULTI_TURN_BENCH_MODEL`) replaces both scripted pieces with a real loopback
OpenAI-compatible model: `createOpenAiCodingAgent` runs a bounded tool loop (read, write, edit,
list, search, shell in a disposable workspace) and `modelUser` rephrases every scripted turn. The
report gains a `model` block (endpoint kind, model id, prompt/completion tokens, requests and tool
calls) next to the same per-turn scores. A failed model request is a scored failure, not a crash.

## State ownership

The harness (`eval-multi-turn/`) owns turn sequencing and scoring and holds no state beyond one run.
The workspace adapter owns a private temporary directory per task and removes it afterwards. The CLI
command wires the shipped reference agent by default: a scripted agent that applies the known-good
edit of each turn, proving the harness and task set. The real-model arm above exercises the same
harness with a local model as both the agent and the user.

## Acceptance scenario

The reference agent passes every turn of every task. A lazy agent that ignores corrections fails the
correction turn on `requested`. A careless agent that satisfies a scope change by deleting a test or
breaking an earlier feature fails with a `regression` naming the broken test. A model user returning
garbage falls back to the script and counts one fallback. The real-model arm was executed on 2026-11-02 with Qwen3-8B Q4_K_M: 0/7 turns passed and 4
regressions were named; the model user rephrased every turn but dropped a requirement in one
turn. That is the measured result for that model; it proves the benchmark runs with real weights,
not that an 8B model succeeds.
