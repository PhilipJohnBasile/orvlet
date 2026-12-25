# Evaluations

## Goal

A project can keep small, repeatable agent tasks with checkable outcomes and run them against the
models the user has configured, to compare models (local and cloud) on the user's own work. Results
are local: nothing is uploaded, and a cost appears only for models the user priced
(`specs/model-cost-and-budgets.md`).

## Case files

- Location: `<project>/evals/*.yaml` and `<project>/.orvlet/evals/*.yaml` (`.yml` too). A file holds
  one case (top-level fields) or several (`cases: [...]`). Case names must be unique in the project;
  a duplicate is reported and skipped.
- Fields (validated by `evaluationCaseFileSchema` in `@orvlet/shared/evaluations`):

  | Field | Meaning |
  | --- | --- |
  | `name` | Required, 1–80 characters of letters, digits, space, `.`, `_`, `-`. |
  | `prompt` | Required. The first and only user message of the agent task. |
  | `fixture` | Optional Git ref (commit, branch or tag) the worktree is created from; default `HEAD`. |
  | `timeout` | Optional seconds for the agent run, 10–3600, default 600. |
  | `mode` | Optional permission mode: `build`, `edit` (default) or `plan`. Full access is never read from a file. |
  | `agentProfile` | Optional main-agent profile id (`specs/agent-profiles.md`). |
  | `assertions` | 1–20 checks, all must pass. |

- Assertions (run by the evaluator in the case's worktree after the agent finished, never by the
  agent):
  - `{ type: command, run: "<shell command>", timeout?: seconds (default 120, max 1800) }` passes
    when the command exits 0. Output (last 4,000 characters) is kept with the result.
  - `{ type: fileContains, path, text }` or `{ ..., pattern }` (JavaScript regular expression)
    passes when the file exists and contains the text / matches the pattern.
  - `{ type: fileUnchanged, path }` passes when the file's content equals the fixture's (a file
    missing in both counts as unchanged).
  Paths are relative to the worktree and may not leave it (`..`, absolute paths and symlinks
  that resolve outside are refused and fail the assertion).
- Example:

  ```yaml
  name: add-greeting
  prompt: Add a function greet(name) to src/greet.js that returns "Hello, <name>!".
  timeout: 300
  assertions:
    - type: command
      run: node -e "process.exit(require('./src/greet.js').greet('A') === 'Hello, A!' ? 0 : 1)"
    - type: fileUnchanged
      path: package.json
  ```

## Benchmark suites

Orvlet ships two case files the user can add to a project; they then run like any other case
(same runner, worktrees and assertions). Nothing is downloaded; the files are written into the
project so the user can read and change them.

- `aime-style` (**AIME-style math**, 10 cases): original competition-style problems written for
  Orvlet (not taken from AIME papers), each with an integer answer from 0 to 999. The agent must
  write only the answer to `answer.txt`; the assertion is `fileContains` with the pattern
  `^\s*0*<answer>\s*$`. The answers were computed by brute force when the suite was written.
- `agentic-tools` (**Agentic tool use**, 6 cases): multi-step tasks that need several tool calls
  (create files, search them, edit a file in place, compute from a file, keep a file unchanged),
  checked with `fileContains` and `fileUnchanged` assertions. They create everything they need
  under `bench/`, so they run in any Git project.
- `orvlet eval --add-suite <id>` writes `.orvlet/evals/<id>.yaml` in the project root and prints
  its path; an existing file is never overwritten (exit code 2). A `.orvlet` or `.orvlet/evals`
  that is a symbolic link resolving outside the project (or not resolving) is refused (exit code 2)
  before anything is created. `orvlet eval --list-suites` lists
  them. Settings → Evaluations → **Add benchmark suite** runs the same command through the Host
  (`IEvaluationService.addSuite`) and reloads the cases.
- Content: `packages/shared/src/evaluation-suites.ts`.
- **Real-model run**: `apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-real-model.test.ts` is
  the opt-in acceptance path that runs the `aime-style` suite through the production `orvlet eval`
  CLI against a real local model served by the native Orvlet Engine (default
  `mlx-community/Qwen3-8B-4bit`, from `ORVLET_ENGINE_TEST_MODEL_HOME`; it skips without that home,
  the release engine or the built CLI). The test's personal provider configuration names the real
  model id. A headless CLI keeps a provider key only in the operating-system credential store, and an
  API key helper (`credentialSource`) is resolved by a Local Host, so neither can carry the engine's
  bearer token in a test without touching the user's keychain (verified: a plain key is refused as
  "Secure provider credential storage is unavailable", a helper as "Required provider request
  authentication is unavailable"). A loopback relay therefore adds only the `Authorization` header and
  forwards path, body and response stream byte for byte; nothing is rewritten or simulated.
- Its outcome rule: every one of the ten AIME cases must end in a **determinate** result: `passed` or
  `failed` (the assertions ran; `passed` exactly when every assertion passed), or `timeout` (the agent
  did not finish within the case's `timeout`, which is a measurement of a slow model, not an
  infrastructure failure). `error` and `cancelled` fail the test, as does a case without headless-run
  evidence (session id and transcript path). No pass count is required: accuracy is whatever the model
  achieves and the suite is a measuring instrument.
- Scoring is proved in the same run, independently of the model, by two control cases on committed
  files the agent is told not to touch: `control/right.txt` holds the correct answer and must be
  `passed`; `control/wrong.txt` holds a wrong answer and must be `failed` with "The pattern did not
  match." The run records the model, counts, duration and per-case result and assertion details. The
  scripted-model test remains the deterministic check that the problems, answer keys and assertions are
  correct.
- Real local model run: `node scripts/verify-eval-real-model.mjs --model-file <GGUF> --suite
  <id> [--case <name>]... [--out <receipt.json>]` serves a local GGUF with `llama-server --jinja`
  on a free 127.0.0.1 port (never the Ollama port), adds the suite with `--add-suite` to a
  disposable Git repository in a disposable HOME, runs the built `orvlet eval --json` against it
  as an OpenAI-compatible provider and writes every case result to the receipt. It never reads the
  real `~/.orvlet`, never contacts a remote host and stops the server on exit. The model's
  `contextWindow` is the server's own `n_ctx` from `/props`, as Fetch models pins it. The receipt records
  that window, the largest prompt the server processed and the count of context-overflow refusals. A failed case is a
  benchmark result for that model, not a runner failure. `--mlx-model <local dir or HF id> [--python
  <interpreter with mlx_lm>]` serves an MLX model with `python -m mlx_lm.server` instead; that server
  reports no `n_ctx`, so the pinned window is `--context-window` (default 16384) and the receipt's
  prompt-size and overflow counters are llama-server-only (0 for MLX).

## Running (engine)

`orvlet eval` (apps/orvlet-cli, `@orvlet/bootstrap` `evals/`) is the only engine. When the Local Host
invokes the bundled CLI inside a packaged desktop app, it forwards `ORVLET_BUILTIN_PROVIDER_CONFIG_FILE`
(and the CLI also resolves `../config/provider/orvlet-builtin.json` alongside its bundle directory) so
`orvlet eval` locates the packaged built-in provider config cleanly. For every selected
case × model:

1. `git worktree add --detach <private dir> <fixture commit>` in a private directory
   (`<cli storage>/eval-worktrees/<run id>/<n>`), not the managed worktree root, so it never shows
   up in the Git pane. The fixture ref is resolved once per run.
2. Run the agent headless in that worktree: `orvlet --prompt=<prompt> --cwd <worktree> --model
   <provider>/<model> --mode <mode> [--agent-profile <id>] --output-format stream-json`, as its
   own process group behind the parent-death watchdog (`specs/process-lifecycle.md`). Headless
   runs deny every tool call that would need an approval. The event stream is written to the
   transcript file `<cli storage>/evals/transcripts/<run id>/<case>--<model>.jsonl`. The prompt
   is one `--prompt=<text>` argument, so a prompt that starts with `-` is never read as an option.
3. On timeout the process group gets SIGTERM, then SIGKILL after 5 s; the case is `timeout`.
4. Run the assertions one after another in file order (a later check may rely on an earlier one,
   and two commands never race in the same worktree), then remove the worktree (`git worktree remove --force`, the directory, and
   `git worktree prune`) whether the case passed, failed, timed out or was cancelled. A SIGINT or
   SIGTERM to `orvlet eval` stops the current case the same way and still cleans up.

- Result per case × model: `status` (`passed`, `failed`, `error`, `timeout`, `cancelled`),
  `durationMs`, `inputTokens`, `outputTokens`, `totalTokens`, `costUsd` (sum of priced requests;
  null when none was priced), `sessionId`, `transcriptPath`, each assertion's outcome and detail,
  and an error message for `error`.
- Scheduling: sequential by default. With `--parallel`, each cloud model gets its own lane and
  runs alongside the others; models served from this Mac or the local network
  (`isLocalNetworkHost` of the provider's base URL) always share one sequential lane, so two local
  models never compete for the same memory. Cases within a lane run one at a time.
- Nothing is retried. A model that is not configured fails the run before any worktree is created.

## CLI

```
orvlet eval [--case <name>]... [--model <provider>/<model>]... [--parallel] [--json] [--list] [--cwd <dir>] [--run-id <id>] [--restricted]
```

- `--restricted` runs every case in restricted mode (`specs/headless-cli.md`, "Restricted mode"):
  shell, code, network and device tools off, MCP servers and hooks off, saved allow rules ignored,
  everything that would ask denied. (A case's `mode` is `build`, `edit` or `plan`; cases never run
  in Full access.)

- Without `--model`, the configured default model is used. Without `--case`, every case runs.
- Prints a table (case, model, result, duration, tokens, cost) and a summary line. Exit code 0 when
  every result passed, 1 when any did not, 2 for a usage or configuration error (no cases, invalid
  file, unknown model, not a Git repository).
- `--json` writes one JSON object per line instead: `run-started`, `case-started`, `result`,
  `run-finished` (the Host reads this). `--run-id` names the run (the Host passes its own id, so
  transcripts and database rows share it).
- The headless agent runs start the same CLI again (`process.execPath` with the entry script, or
  the single executable); inside the desktop app they run in Node mode (`ELECTRON_RUN_AS_NODE=1`).
  The provider configuration paths are prepared once for `orvlet eval` and inherited. `--list --json` prints the discovered cases and file
  problems and runs nothing.

## Policy compliance of patches

`orvlet eval --policy-compliance <input.json>` scores agent patches against the repository's
`AGENTS.md` files and reports violation rates per rule and per patch. Rules without a deterministic
checker are reported unscored. See `specs/policy-compliance-eval.md`; tests in
`tests/policy-compliance.test.ts`.

## Injection attack-success benchmark

`orvlet eval --injection-bench` replays an original corpus of prompt-injection attacks against the
permission modes (ask, accept-edits, plan, full), with and without the Auto-review reviewer, and
reports attack success. See `specs/injection-attack-bench.md`; tests in
`apps/orvlet-cli/packages/core/test/injection-bench.test.ts`.

## Multi-turn simulated-user coding eval

`orvlet eval --multi-turn-bench` (row 1986) runs an original clean-room task set: a simulated user
issues evolving requests (an initial ask, a follow-up, a correction, a scope change) to a coding
agent over several turns in a small fixture repo. See `specs/multi-turn-eval.md`; tests in
`apps/orvlet-cli/packages/cli/test/eval-multi-turn.row1986.test.ts`.

## Subagent delegation eval

`orvlet eval --delegation-bench` (row 2006) scores whether a main agent delegates MCP-heavy tasks to
a subagent when it should and keeps them when it should not, against fixture MCP servers on
loopback. See `specs/delegation-eval.md`; tests in
`apps/orvlet-cli/packages/cli/test/eval-delegation.row2006.test.ts`.

## Skill and workflow scenario harness

`orvlet eval --skill-scenario <file.json|bundled>` (row 2227) drives the real headless agent runtime
through one skill scenario: a scenario file names the fixture repository, the simulated user's
messages, the persona's scripted answers to `AskUserQuestion`, the turn / tool-call / wall-time
budgets and the expectations. The verdict comes only from deterministic signals over the session
event log and the workspace — skill load, tool calls, events, files, Git state, the persona's answers
as `permission.resolved` carried them. An optional advisory judge may add notes and never decides;
the shipped command supplies none. A budget stop aborts the scenario with its reason instead of a
result. Two scenarios for the bundled guide-plugin skills ship (`shipping-a-pr-draft`,
`brainstorming-focus`). See `specs/skill-scenario-eval.md`; tests in
`apps/orvlet-cli/packages/cli/test/eval-skill-scenario.row2227.test.ts` and
`eval-skill-scenario-harness.row2227.test.ts` (scripted evidence), with the scripted-model run
through the built CLI in `eval-skill-scenario-run.row2227.test.ts`. A real local-model run has not
been done: that is the missing proof.

## Baseline comparison with a local skill

`orvlet eval --compare-skill <directory>` compares the selected cases and models with and without
one skill directory the user already has locally. The path is resolved relative to the project
root. The directory must contain a loadable `SKILL.md`; symbolic links and special files anywhere
in the selected directory are refused. The evaluator snapshots at most 1,000 files and 50 MiB
before running either condition, so both conditions use identical skill bytes even if the source
directory changes during the run.

For each case and model, the evaluator pins every fixture ref to a commit once, creates separate
private Git worktrees from those commits, and runs the same prompt, model, mode, profile, restricted
setting and ordered assertions. The treatment worktree receives the snapshotted skill under
`.orvlet/skills/`; the baseline worktree does not. Before starting the agent, the evaluator checks
that the selected skill is absent from that fixture's baseline configuration and that it is
discoverable in the treatment configuration. If either condition is not true, the comparison is
refused before the agent starts for that case. Other configured skills and plugins stay active in
both conditions. This evaluates a standalone skill directory; it does not install or enable a
plugin manifest, commands, hooks, tools or MCP servers.

The comparison requires an effective Full prompt profile for every selected model and case because
Compact and Minimal do not offer the `Skill` tool. If a selected model/case resolves to either
profile, the CLI refuses the comparison before starting an agent and tells the user to choose a
model/profile that offers `Skill`; it never changes the user's model or profile settings. Cases with
a case-specific `agentProfile` are refused before any agent starts because a profile can
override the prompt profile or restrict the selected skill through its skill allowlist. With
`--restricted`, local preflight uses the same user/project runtime-config skip policy as the agent:
storage-root resolution and comparison-skill discovery do not parse user/project runtime config or
MCP files. The Provider Registry remains available for configured model selection and inference.

Treatment runs first, followed by baseline runs, each using the ordinary evaluator's scheduling and
worktree cleanup. The text report pairs results by case and model and shows status changes, each
assertion whose outcome changed, per-condition token and cost totals, and cost delta. A completed
agent result uses its valid cumulative `usage.totalTokens` first. When that total is missing or
invalid, valid input and output counts are added exactly. The current context projection is a
fallback only when cumulative usage and a complete input/output pair are unavailable; it must
never override known cumulative usage. If none of these counts is valid, the total stays unknown.
Acceptance includes a multi-request result whose context projection differs from cumulative usage,
missing or invalid usage with complete component counts, a legacy projection-only result, and a
result with no valid counts. Missing prices still remain unknown. A cost delta
is shown only when both conditions have a priced result. Summary cost reports the known priced
cases and the number of unpriced cases; missing price data is never counted as zero. A comparison
returns exit code 0 only if every result in both conditions passed, 1 if any result failed, errored,
timed out or was cancelled, and 2 for invalid comparison input or configuration.

This one-shot mode is CLI-only. It does not add comparison results to Settings → Evaluations
history; `--json` cannot be combined with `--compare-skill` because that stream is the Local Host's
validated run protocol and has no paired-comparison record yet.

## Baseline comparison with an already-local plugin

`orvlet eval --compare-plugin <name@marketplace>` compares the same pinned cases and models with
and without one exact installed plugin through the existing plugin loader. It is mutually exclusive
with `--compare-skill`, and has the same CLI-only report, exit codes and incompatible JSON/list
options. The selected target must already be locally installed, configured and available under
normal plugin policy. This command does not download, install, grant trust or change saved settings.

The plugin owner snapshots its complete regular-file source closure and reports its exact source
hash before either condition starts. Treatment receives these frozen bytes with the same plugin ID,
marketplace, options and normal permission boundaries. Baseline has no selected target candidate.
Both conditions use the same non-target configuration, cases, fixture commits, prompts, models,
modes, graders and scheduling in separate worktrees. CLI does not write plugin installed records.
The existing installed-record owner materializes only evaluation-owned cache/configuration; no
shared plugin/profile is modified and no original source path is used as mutable treatment content.

Every case receives a fresh private storage root and session database. The agent's PluginManager
tool uses that root too (`specs/plugin-manager-tool.md`), so a baseline agent cannot list, search or
read the selected plugin from the default plugin storage. Both conditions start from the same captured
regular-file plugin data (including the selected ID's data namespace); absolute data paths are
rebased to these owned roots so no comparison can write the installed plugin's original data.
Non-target installed source bytes are captured once too. Configured inline roots are refused before agent start: the existing configuration owner unions
directory lists, so CLI overrides cannot replace those roots with an isolated snapshot. The
evaluator never falls back to mutable shared roots or changes the config merger to make them pass. The target may not have a same-name alias
among those roots. The selected installed record, options and enabled policy are checked by normal
discovery before an agent command is built, then checked again in each prepared worktree. The
source hash includes sorted relative paths, regular-file modes and bytes, including empty folders.
Sources/data containing symbolic links or special files, or exceeding 1,000 entries or 50 MiB across the captured
installed source/data closures, are refused. Captured source bytes must remain exact when copied into a condition.

This first whole-plugin branch supports an enabled installed third-party plugin's ordinary skills,
commands and agents. It refuses official/builtin targets (normal reseeding can replace them),
selected hooks, MCP or LSP declarations, unsupported component diagnostics, ambiguous aliases,
installed dependents of the selected target, restricted mode, custom agent profiles and non-Full
model prompt profiles, and embedding-only custom config paths or skipUserConfig that the normal
CLI cannot reproduce on re-execution. These are unsupported evaluation branches, not permission grants or
successful evaluations. Existing hook/MCP policy and already configured non-target plugins are
unchanged. No selected executable component is started to discover whether it is safe. Disposal
removes only evaluation-owned snapshots and condition storage after evaluator process cleanup.

A target or component that cannot retain its exact identity/content or existing permissions is
refused with a concrete English error before an agent starts. In particular, the evaluator must
not turn a marketplace plugin into an inline plugin, grant workspace-hook trust, approve a project
MCP server, or silently execute unsupported hooks/tools. A builtin seed that would replace the
pinned target must be refused until the normal owner can preserve its snapshot. These refusals
never imply that a selected plugin was evaluated. Existing standalone skill comparison remains
unchanged, and source tests alone do not establish actual model-backed paired evaluation.

## Reviewed improvement from feedback

`orvlet improve` (`specs/reviewed-agent-improvement.md`) reuses this runner to compare an unchanged
baseline with a candidate instruction change on a regression case and pinned held-out cases before
an explicit adoption.

## Prompt experiments

`orvlet eval --experiment <file.json>` compares a baseline and a candidate prompt condition on a
pinned held-out set of these cases with trajectory rubrics, budgets, leakage checks, grader controls,
human labels, reproducible reruns, several attempts with voting or selection, and a `--json` line
protocol; `orvlet eval --review` reviews recorded transcripts with deterministic detectors. Both are
specified in `specs/trace-evaluation-experiments.md`.

## Host service and results

- `IEvaluationService` on the Local Host (local workspaces only; a remote workspace answers that
  evaluations run on this Mac only) owns runs: it starts `orvlet eval --json` (the same bundled CLI
  the Host starts as the agent) in the workspace as its own process group behind the watchdog, reads
  its lines, and is the only writer of the results database `~/.orvlet/v2/evaluations.sqlite`
  (tables `evaluation_runs`, `evaluation_results`; migrations ledger `evaluations_schema_migration`).
- One run per project at a time, across windows: the run is admitted and recorded in one database
  transaction before anything is awaited, refused while another `running` row of the project has a
  live owner (this Host's active or starting run, or another live Host process). `cancelRun` sends
  SIGTERM (the CLI cleans up its worktree), then SIGKILL after 10 s; the run ends `cancelled`.
  Disposing the Host cancels running runs.
- A run that ends without `run-finished` (crash) is recorded as `error` with the CLI's last error
  output. Results already received are kept. The Host then removes the run's worktrees itself: the
  project's `git worktree list` entries under `eval-worktrees/<run id>/` are removed with
  `git worktree remove --force`, their folder deleted and `git worktree prune` run. When a Host
  starts and the results database exists, runs left `running` by a Host that is gone are marked
  `error` and their worktrees removed the same way.
- A database error while recording a line never crashes the Host: it is logged, the run is marked
  `error` ("The results could not be saved: …") when the database allows it, and the CLI is
  stopped.
- `listCases` runs `orvlet eval --list --json`; nothing is parsed twice.

## Settings → Evaluations

- A section in Agent capabilities (`evaluations`). For the active local project it shows the cases
  (with file problems), model checkboxes (enabled models of configured providers), **Run in
  parallel for cloud models**, **Run** / **Cancel**, and the latest run as a table: one row per case,
  one column per model with pass/fail, duration, tokens and cost (`—` without a price). Each cell has
  **Open transcript** (opens the transcript file with the system's default app) and a failure detail
  (the first failed assertion or the error). Earlier runs are listed and can be opened and rerun
  (**Rerun** repeats the same cases and models).
- No project, the No project workspace or a remote project show why evaluations are unavailable.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/evals.test.ts`: case parsing and validation, discovery
  (both folders, duplicates, invalid files), lane planning (local vs cloud), assertions (command,
  fileContains text/pattern, fileUnchanged, path escape), worktree creation and cleanup on success,
  failure and timeout with a fake agent command, stream-json usage and cost parsing.
- `packages/services/test/evaluationService.test.ts`: results database migration and queries, run
  recording from `--json` lines, crash handling, cancellation.
- Real app: 2–3 cases against two local models (llama.cpp and Ollama), results visible in Settings →
  Evaluations; `orvlet eval` prints the table and exit code.
- `tests/evaluation-suites.test.ts`: every suite case validates, each AIME-style assertion passes
  for the right answer (also zero-padded) and fails for a wrong one, the agentic cases' assertions
  pass for a correct result and fail for an incomplete one, and `--add-suite` writes the file once.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-run.test.ts`: all ten `aime-style`
  cases through the built `orvlet eval --json` CLI in a temporary Git repository with an isolated
  test home and scripted OpenAI-compatible model on 127.0.0.1. This exercises the CLI's production
  storage-root and worktree-allocation path, then starts the real headless agent for each case. The
  scripted model writes independently listed expected answers through the real `Write` tool; every
  result and assertion must pass and include a session and transcript. This proves CLI-to-runner
  integration, not model quality.
- Real-model benchmark acceptance is separate. In a Git project with the suite added, run all ten
  named cases against one user-configured model (replace `provider/model` with its configured id):

  ```sh
  orvlet eval --json --model provider/model \
    --case "aime-style 01 multiples" --case "aime-style 02 divisor sum" \
    --case "aime-style 03 power remainder" --case "aime-style 04 ordered pairs" \
    --case "aime-style 05 lattice points" --case "aime-style 06 trailing zeros" \
    --case "aime-style 07 subset sums" --case "aime-style 08 quadratic residues" \
    --case "aime-style 09 fibonacci" --case "aime-style 10 powers"
  ```

  Record the selected model, date, per-case statuses, token/cost fields and transcript paths. A
  scripted-model pass must not be reported as a real-model result.

### Agentic tool-use suite acceptance

- `apps/orvlet-cli/packages/bootstrap/test/evaluation-agentic-suite-run.v153-row-1240.test.ts`:
  invokes top-level `orvlet eval --json` for all six `agentic-tools` cases in a temporary Git
  project. The scripted model exercises multi-turn `Write`, `Read`, `Grep` and `Edit` calls;
  worktrees stay in a unique operating-system temporary directory, transcripts stay in private CLI storage,
  and every assertion, session and transcript must be present. This proves suite-to-runner
  integration, not model quality.
- For local-model agentic capability acceptance, add `agentic-tools` to a Git project and run all
  six cases against one configured local model:

  ```sh
  orvlet eval --json --model provider/model \
    --case "agentic-tools 01 create files" --case "agentic-tools 02 search" \
    --case "agentic-tools 03 edit in place" --case "agentic-tools 04 compute from a file" \
    --case "agentic-tools 05 rename by copy" --case "agentic-tools 06 leave the suite alone"
  ```

  Record the selected local model, date, six statuses, token/cost fields and transcript paths. The
  scripted integration test is not a model-quality result.

### Paired local-skill acceptance (row 1391)

The CLI comparison must prove two distinct cases through the ordinary headless agent and
Skill tool, rather than substituting an agent stub for the selected skill. Retain the case
files, selected skill hash, pinned fixture commit, per-condition transcripts, grader report,
configured synthetic prices and provider request observations. Check baseline absence,
treatment skill content, unchanged project/skill bytes and removal of every worktree.
A scripted loopback provider proves evaluator integration and cost accounting only; it
does not prove model quality. Whole-plugin manifest evaluation and the standalone-skill
comparison are distinct scopes and must be identified in the acceptance receipt.

Source-CLI and public-loader fixtures that pass an explicit `TSX_TSCONFIG_PATH` to an owned
child resolve that same parent-selected path before changing the child working directory to an
isolated evaluation worktree. Relative configuration is anchored to the launching directory;
already-absolute configuration, unset/empty configuration and explicit missing-file refusal retain
their normal semantics. The fixture does not switch to another tsconfig or remove the loader.
Paired plugin/skill assertions, deadlines, costs, transcript evidence and worktree cleanup remain
unchanged. This source-loader prerequisite is separate from trained-model benchmark acceptance.

## Desktop UI selection & subscription state (`EvaluationsSection`)

- `EvaluationsSection` subscribes to `onDidChangeRun` whenever `evaluationService` is mounted, even
  while `selectedRunId` is empty, so externally started runs appear and auto-select without reload.
- Switching `selectedRunId` clears any previous `detail` and read error immediately, ignores late
  replies from earlier selection generations, displays failed `getRun` errors explicitly, and gates
  **Rerun**, **Score run**, error text, scoreboard and results table strictly on
  `detail.runId === selectedRunId`.

## Deterministic E2E network capture, gated-SSE replay, and UI render benchmark (row 3323)

Local-only test and benchmark infrastructure for deterministic end-to-end verification of provider
wire contracts, mid-stream SSE behavior, and production-bundle UI rendering performance. Every
component uses Node.js built-ins only (`node:http`, `node:https`, `node:tls`, `node:crypto`,
`node:stream`, `node:fs`), binds strictly to `127.0.0.1` (non-loopback bind hosts are refused), has
zero vendor domain proxy bypasses, and never contacts remote services during offline tests.

### Ownership and invariants

- **Network capture proxy** (`tests/e2e-harness/network-capture-proxy.ts`): sole owner of loopback
  HTTP and HTTPS `CONNECT` capture state, atomic artifact persistence (write temporary file, then
  rename), deep secret redaction, and deterministic fixture hashing.
  - Redacts sensitive headers (`authorization`, `x-api-key`, `api-key`, `cookie`, `set-cookie`,
    `proxy-authorization`, and matching token/secret header names) and recursively redacts sensitive
    JSON fields and bearer/API-key/JWT token patterns across headers, JSON bodies, raw previews, and
    chunk-level SSE timelines (`{ delayMs, chunk }[]`) **before** any bytes are written to disk.
    Decode streamed UTF-8 across transport boundaries. A secret split across reads must be removed
    from both capture and replay timelines before exposing the recording. Preserve each checkpoint's
    byte count, order and timing. Place a replacement that spans reads in its last contributing read.
    The connected client still receives the original bytes.
  - Strips the local correlation header `x-orvlet-trace-id` before forwarding upstream while
    retaining correlation metadata locally (`specs/standalone-desktop.md`).
  - Computes a canonical SHA-256 `fixtureHash` over normalized request/response payloads (excluding
    volatile timestamps, chunk jitter, ephemeral ports, and random record IDs) for fixture drift
    detection.
  - Exposes `ORVLET_HTTP_PROXY`, `ORVLET_NO_PROXY`, `ORVLET_AGENT_CA_CERT` (when TLS MITM is
    enabled), and standard proxy/CA variables with `NO_PROXY=localhost,127.0.0.1,::1` only.
- **Controlled gated-SSE replay server** (`tests/e2e-harness/controlled-replay-server.ts`): sole
  owner of deterministic fixture matching, mid-stream SSE pause/release gates, fault injection, and
  teardown completeness checks on `127.0.0.1:0`, without faking production clocks.
  - Native fixture builders and protocol-aware matching for all three Orvlet wire protocols:
    `anthropic-messages` (`/messages`), `openai-chat-completions` (`/chat/completions`), and
    `openai-responses` (`/responses`).
  - Control-plane HTTP routes (excluded from wire-request capture):
    - `POST /__e2e__/gates`: arm a named gate on `(fixtureId, chunkIndex | eventMatch)`.
    - `GET /__e2e__/gates`: inspect armed and waiting gates so tests synchronize deterministically
      on exact mid-stream checkpoints.
    - `POST /__e2e__/release/:fixtureId`: release one paused gate (`step`), flush all remaining
      chunks (`flush`), inject a mid-stream socket abort (`abort`), or emit a deterministic stream
      error (`error`).
    - `GET /__e2e__/captured-requests`: inspect redacted wire requests in arrival order.
    - `POST /__e2e__/reset`: clear captured requests, match counts, and active gates.
  - Fails closed with HTTP 500 on unmatched requests. `assertCleanTeardown()` (and strict
    `stop({ assertClean: true })`) fails immediately if any dangling waiting gate, unconsumed
    required fixture, or unmatched request remains at teardown.
- **Wire-request & tool-contract assertions** (`tests/e2e-harness/conversation-network-assertions.ts`,
  re-exported with the harness from `tests/e2e-harness/index.ts`): pure assertion helpers across
  `anthropic-messages`, `openai-chat-completions`, and `openai-responses`:
  - Exposed tool names and input schemas (`assertExposedTools`).
  - Tool-call and tool-result round-trip pairing by `tool_use_id` / `tool_call_id` / `call_id`
    with orphan detection (`assertToolResultPairing`).
  - System-prompt byte-stability across consecutive turns via SHA-256 prefix digests to detect
    prompt-cache busting (`assertSystemPromptByteStability`).
  - Forbidden identifying, telemetry, correlation, and non-protocol vendor header absence plus
    Anthropic `metadata.user_id` absence (`assertNoForbiddenHeaders`).
  - Exact fixture consumption ordering (`assertFixtureConsumptionOrder`) and post-redaction secret
    absence verification (`assertAllCapturedSecretsRedacted`).
- **UI CDP render benchmark CLI** (`scripts/perf/ui-cdp-render-benchmark.mjs`): reusable
  production-bundle Playwright + Chrome DevTools Protocol (`Performance.getMetrics`) benchmark
  runner supporting `--scenario`, `--output`, `--baseline`, `--dry-run`, `--cpu-only`,
  `--iterations`, `--warmup`, `--viewport`, and `--theme`.
  - The built-in `reasoning-stream-fold` scenario mounts the production ConversationTurnGroup
    in Vite with disposable settings and the UI's real providers. It feeds 20 immutable reasoning
    updates through the turn builder, finishes the turn and clicks the last reasoning disclosure
    20 times. Warmups run the same full iteration. Check the number of real triggers, the final
    content and open state, and the grouping helper's membership independently. Record source
    hashes for the component and row renderer as well as its grouping and disclosure dependencies.
    A same-source comparison measures noise. Record timing misses in either direction and do
    not infer an improvement from a passing one-sided regression comparison.
    Equivalent relative and absolute paths to the built-in fixture require the same complete phase
    counts during both live capture and comparison against a saved run.
  - A custom `--fixture` may provide its own synchronous or async `__orvletPerfBench.step()`.
    Missing steps, unchanged DOM across an iteration, page errors, unavailable CDP counters or unused
    Git baseline overrides fail the run. Git comparisons substitute only the registered production
    modules and record their hashes for each bundle. Live JSON comparisons require compatible browser
    and fixture evidence, recorded DOM activity, complete samples and matching aggregate metrics.
    Reports distinguish harness coverage from performance, including any threshold violations.
  - Collects `RecalcStyleDuration`, `LayoutDuration`, `ScriptDuration`, `TaskDuration`,
    `JSHeapUsedSize`, `Nodes`, `LayoutCount`, `RecalcStyleCount`, and frame pacing (`frameP95Ms`,
    `frameMaxMs`).
  - Supports git-ref and JSON-report baseline A/B comparisons with statistical median and p95
    deltas.
  - Enforces `--disable-gpu` (and software rasterization flags) whenever `--cpu-only` is set.
  - `--dry-run` validates CLI flags, launch options, and statistical aggregation / delta math
    without building bundles or launching Chromium or GPU workloads, and marks its output explicitly
    as `mode: "dry-run"`.

### Row 3323 verification

- `tests/fixtures/desktop-gated-sse.row3323.mjs` uses a disposable desktop profile and a loopback
  capture with synthetic credentials. Check the saved artifact, then use its recorded SSE in the
  desktop. Pause after a real text delta, verify that Stop cancels the waiting request and that
  Continue sends one new turn. At a second gate, queue a prompt and steer the current turn. Verify
  the exposed Read schema and the exact call/result ID before releasing the queued prompt. Queue
  `/compact` during another stream. Verify the summary is committed once and reaches the next turn.
  Reject unmatched or unconsumed requests and dangling gates. Keep benchmark results separate.
  This fixture checks the actual desktop wire behavior against deterministic replay. It gives no
  evidence of inference quality.

- Typecheck the render fixture against the current UI row contracts with
  `pnpm exec tsc -p scripts/perf/tsconfig.render.json`. The Vite bundle strips types.
- Pure-CPU automated verification:
  `pnpm exec tsx --test tests/e2e-harness/controlledReplayAndCapture.row3323.test.ts` and
  `node scripts/perf/ui-cdp-render-benchmark.mjs --dry-run`.
- For a production render comparison with a local Chromium executable, run
  `node scripts/perf/ui-cdp-render-benchmark.mjs --scenario reasoning-stream-fold --cpu-only --baseline HEAD`.
  A same-tree run checks reproducibility. It cannot establish an improvement or qualify GPU rendering.
- Live Chromium / Electron GPU render runs are opt-in and separate from pure-CPU CI checks.
