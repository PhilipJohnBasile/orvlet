# Test independence check and mutation pass (row 1969)

## Goal

When one agent session wrote both an implementation file and the tests that cover it, passing
tests prove little: the same author may have encoded the same mistake twice. Orvlet flags that
situation and offers a local mutation-testing pass that shows whether the tests fail on injected
faults.

## Product rules

- **Detection** reads the task's persisted `fileChanges` (the per-turn snapshots the Review pane and
  task change summary already use). A test file is one whose path has a `test`/`tests`/`__tests__`
  segment or a `.test.`/`.spec.`/`_test.`/`test_` name. A test *covers* a source file when it was
  written in the same task and either imports it (relative import resolving to the source path) or
  shares its base name. Pairs where the source was not written in the same task are not flagged.
- The flag is advisory: it lists `{ test, source, turnIndex }` and offers the mutation pass. It
  never blocks or edits anything.
- **Mutation pass** (`runMutationPass`) never touches the user's working tree. It copies the
  project into a scratch directory under the OS temp directory (symlinking `node_modules`, skipping
  `.git`), applies one mutant at a time to the copy, runs the caller-supplied test command (an argv
  array, no shell) for the touched tests, and removes the scratch directory afterwards.
- Mutators include:
  - Deterministic line-based regex mutators (backwards-compatible `enumerateMutations`), skipping comment lines: flip a comparison (`===`<->`!==`, `<`<->`>=`, `>`<->`<=`), change an integer constant (n -> n+1), drop a return value (`return x;` -> `return;`).
  - **AST Unfalsifiable-Guard Mutator** (`enumerateGuardMutants` / `runGuardMutationAudit` in `packages/services/src/session/testMutators.ts`): uses the TypeScript compiler AST (`typescript`) to locate defensive guard and validation branches (`if (...) throw ...`, `if (...) return ...`, assertion calls such as `assert(...)` / `assert.*(...)`, and `guard ... else` patterns in supported syntax), generates single-guard neutralized mutants from a SHA-256 hash-verified original backup, restores the exact original content in a `finally` block (verifying post-restore hash matches the original), and reports **unfalsifiable guards** (guards whose neutralization still passes the paired test suite).
- **Two-Stage Sandbox Mutation (`compile` vs `assert`)** (`runTwoStageMutation` in `packages/services/src/session/testMutators.ts`): separates Stage 1 (syntax/type/compile check) from Stage 2 (runtime test assertion execution). Mutants that fail Stage 1 compilation are classified as `compile_error`, and mutants that exceed the timeout are classified as `timeout`; **compile errors and timeouts are never counted as valid test assertion kills**. Only mutants that pass Stage 1 compilation and fail Stage 2 assertions count as `killed` (`assert_fail`). Also supports control-arm classification (`goldPass`, `neutralStubFailed`, `wrongReturnFailed`, `astMutantKilled`) so weak oracles cannot pass via broken controls.
- A baseline run must pass first; otherwise the result is `baseline-failed` and nothing is mutated.
- Bounds: at most `maxMutants` (default 12) mutants and `timeoutMs` per run (default 60 s). In legacy `runMutationPass`, a timeout counts as killed for backwards compatibility; in `runTwoStageMutation` / `runGuardMutationAudit`, timeouts and compile errors are explicitly excluded from valid test kills.
- Report: `killed`, `survived` (file, line, mutator, original and mutated text), `compileErrors`, `timeouts`, `unfalsifiableGuards`, and a score. A survivor or unfalsifiable guard means the tests never failed on that fault. Local only; no network, no model.

## State ownership

Stateless service functions in `packages/services/src/session/testIndependence*.ts`; nothing is
persisted. The scratch directory is owned by the call and always removed.

## Acceptance scenario

A fixture repo has `src/math.js` with `isAdult(age)` (`age >= 18`) and `add`. A weak test only checks
`add(1,1)===2` and one value of `isAdult`; a strong test checks the 18 boundary. Same-task writes of
both are flagged. The pass reports a surviving comparison mutant for the weak test and kills it for
the strong test. The fixture working tree is byte-identical afterwards.

## UI wiring

Under a turn's changed files (conversation file summary) a local project shows an advisory notice when that turn wrote both a test and
a source file it covers (`findSelfWrittenTests`, `packages/ui/src/v4/selfWrittenTests.ts`: test path rules as above, coverage by
relative import in the added lines or shared base name). **Check the tests** calls the Host method
`checkTestIndependence({workspacePath, tests, sources})`, which infers the test command from the project's own files
(`inferTestCommand`: vitest, jest, plain `node --test` for .js, `node --import tsx --test` for .ts with tsx, pytest, `go test ./...`;
none recognised -> "No test command could be inferred") and runs the scratch-copy pass. Paths outside the project are rejected.
Nothing runs until the button is pressed; remote projects do not show the notice.

Executed: `tsx --test packages/services/test/testIndependenceRun.row1969.test.ts` (2), `packages/ui/test/selfWrittenTests.row1969.test.ts` (1),
`tests/fixtures/test-independence-real-app.row1969.mjs` in the source Electron app (flag shown, surviving mutant listed, tree unchanged).
Not built: the "separate verifier subagent" alternative; mutators are line-based JS/TS-style regexes.
