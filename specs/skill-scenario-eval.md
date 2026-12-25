# Skill and workflow scenario harness

Ledger row 2227. `orvlet eval --skill-scenario <file.json|bundled>` drives a **real agent runtime**
through one skill scenario: a scenario file names the workspace, the simulated user's messages, the
persona's answers, the budgets and the expectations. The verdict comes only from deterministic
signals over the session event log and the workspace. A model may add advisory notes and never
decides anything.

## Goal

One scenario answers one question: *when this skill runs here, does it do what it says it does?*
The answer must be reproducible from recorded evidence, so the harness passes or fails on files, Git
state, tool calls and session events that anybody can re-read — never on an impression of the
transcript.

## Scenario files

A scenario is one JSON object. `--skill-scenario bundled` runs every shipped scenario; a path runs
that file; a bundled id (`shipping-a-pr-draft`) runs that one. A bundled id is matched before the
path, so a file whose name is a bundled id must be renamed. Files are validated by
`skillScenarioSchema` (`eval-skill-scenario/scenario.ts`) before anything is created, and a file that
does not validate is a usage error (exit 2) that names the field.

| Field | Meaning |
| --- | --- |
| `id` | Required, 1–80 characters of letters, digits, `.`, `_`, `-`. |
| `title` | Required short label for the report. |
| `skill` | Optional skill under test, recorded in the report (the checked expectation is `expect.skill`). |
| `prompt` | Required first simulated-user message. |
| `followUps` | Optional ordered later messages; each is one further turn of the same session. |
| `persona.answers` | Required non-empty list of `{ match, answer }`: the persona's scripted replies. |
| `workspace.files` | Files written into a fresh fixture repository before the agent starts. |
| `workspace.commit` | Commit the fixture files first (default `true`), so Git state has a known start. |
| `budgets.maxTurns` | Assistant turns one message's run may spend, default 8. |
| `budgets.maxToolCalls` | Tool calls the whole scenario may spend, default 40. |
| `budgets.maxWallTimeMs` | Wall time the whole scenario may spend, default 300000. |
| `expect` | The deterministic expectations, below; at least one must be present. |

### Expectations (deterministic, all must hold)

| Expectation | Passes when |
| --- | --- |
| `expect.skill` | The `Skill` tool was called with this name and its `tool.updated` result has `result.success` true. A missing or failed load fails the expectation, so "the skill exists" is proved, not assumed. |
| `expect.toolCalls.required` / `forbidden` | Every required tool appears at least once among `tool.updated` `kind: "scheduled"` events; no forbidden tool appears. |
| `expect.events.required` / `forbidden` | The session event log contains / does not contain these protocol event types (`tool.updated`, `permission.requested`, `permission.resolved`, `turn.completed`, …). |
| `expect.files` | Each `path` exists in the workspace and contains every `contains` string and none of the `absent` strings. Paths are relative to the workspace and may not leave it. |
| `expect.git.branch` | The current branch equals the value. |
| `expect.git.statusPaths` | Each path appears in `git status --porcelain`. |
| `expect.git.clean` | The workspace is clean (or dirty when `false`). |
| `expect.git.newCommits` | Commits beyond the fixture commit: `max` caps the count, `messageContains` requires a matching message. |
| `expect.questions` | A question with this `header` was asked (`permission.requested` for `AskUserQuestion`) and resolved with `decision: "modify"`; when `answer` is given, the resolved `modifiedInput.answers` value equals it. |
| `expect.turns.minCompleted` | The event log contains at least this many `turn.completed` events, which is how a follow-up message's answer is checked. |

An expectation that does not hold is recorded as a failed check with its evidence (the missing path,
the tool that never ran, the answer that differs). A scenario passes only when no check failed and
the run was not aborted.

## Simulated user and persona

- The **simulated user** is the scenario's script: `prompt`, then each `followUps` entry, one per
  turn, in order, into the same session (turn 1 creates it, later turns continue it). Messages are
  sent verbatim (`verbatim: true`): no slash command, no `!` or `@` expansion, so the scenario text
  is the only input the agent ever sees.
- The **persona** answers `AskUserQuestion` through a `PermissionBrokerPort`
  (`eval-skill-scenario/persona.ts`). Each question's header and question text are matched,
  case-insensitively, against the scripted `match` strings; the first rule that matches any question
  of the call supplies that question's `answer`. A call in which no question matched is **denied**,
  with a reason that says so, and that is visible as a failed `expect.questions` check instead of a
  silent skip.
- The persona broker answers questions and nothing else. Every other `ask` — a file edit outside
  permission mode, a shell write, an approval — is denied exactly as a headless run denies it
  (`specs/headless-cli.md`). The harness never approves work on the user's behalf; it has no option
  that does so.

## Budgets and aborts

Budgets bound a run that would otherwise go on forever, and every abort names its reason in the
report (`status: "aborted"`, `abort.reason`, `abort.detail`):

- **Turn budget** — `budgets.maxTurns` assistant turns for one message's run. The headless run stops
  through the existing per-run caps (`RunCaps`) and the result line carries `cap: "max_turns"`.
- **Tool-call budget** — `budgets.maxToolCalls` across the scenario. Each run receives the calls that
  remain; the run stops with `cap: "tool_call_cap"` when it exceeds them, and the harness also stops
  before issuing a message once the budget is spent.
- **Wall-time budget** — `budgets.maxWallTimeMs` across the scenario. Each run receives the time that
  remains; it stops with `cap: "wall_time"`, and the harness stops before issuing a message once the
  deadline has passed.

A partial result line names the cap that stopped the run in `cap` (a closed set: `max_turns`,
`budget_exhausted`, `tool_call_cap`, `wall_time`); `terminalReason` keeps its closed meaning
(`specs/sdk-host-control.md`) and maps the two new caps to `max_turns` and `interrupted`. Callers
branch on `cap`, never on message text. When a run stops, the abort reason is that cap; when the
harness itself stops, the reason is the budget it checked.

## The verdict, and the judge that cannot give one

`scoreScenario(scenario, evidence)` takes the scenario and its recorded evidence — the event log's
signals, the probed workspace and the fixture's commit count — and nothing else. Its signature has no
judge, so no judge can move a verdict. The result of a scenario is
`passed`, `failed`, `aborted` or `error`, decided in that order of authority: an abort is never a
pass, a failed check is never a pass.

An **advisory judge** is an optional `complete(prompt) => string` a caller may supply to
`runAdvisoryJudge`. When present it sees the scenario, the recorded signals and the final response and
returns notes; the report stores them under `judge` with `status: "ok" | "absent" | "failed"` and
`decided: false` always. Judge notes are written after the verdict exists and are never read by
`scoreScenario`. `orvlet eval --skill-scenario` supplies no judge, so a shipped run reports
`judge.status: "absent"`; supplying one is how a caller adds notes. (`orvlet eval --experiment`
refuses model judging entirely — this is the narrower promise: notes only, and structurally no vote.)

## State ownership

- The **harness** (`eval-skill-scenario/`) owns turn sequencing, budget accounting and scoring. It
  holds no state beyond one scenario.
- The **driver** owns the headless runs: it calls the same `runPrompt` the CLI uses, with
  `--output-format stream-json` into a capturing context, in `edit` permission mode (file edits are
  allowed, everything else that asks is denied), and one persona broker for the whole scenario. It
  keeps the raw lines of every run as the scenario's event log.
- The **workspace adapter** owns a private temporary fixture repository per scenario (Git init,
  fixture files, one fixture commit) and removes it afterwards.
- **Sessions** are ordinary headless sessions in the user's own storage, exactly as `orvlet -p` leaves
  them: the harness keeps their ids in the report and does not delete them. The fixture repository is
  the only thing it removes.
- The **report** is written to `skill-scenario-report.json` (or `--out`), format
  `orvlet.skill-scenario` v1: per scenario status, failed checks with evidence, budgets spent,
  session id and turn count, judge notes.

## CLI

```
orvlet eval --skill-scenario <file.json|bundled> [--case <id>]... [--model <provider>/<model>] [--out <report.json>] [--json] [--cwd <dir>]
```

- `--case` selects bundled scenario ids and only with the target `bundled`; with a scenario file or
  one bundled id it is a usage error (a file and a bundled id each hold one scenario).
- Exit code 0 when every scenario passed, 1 when any failed, was aborted or errored, 2 for usage
  (invalid file, unknown id, `--restricted`).
- `--restricted` is refused with this flag: the persona answers questions in a normal `edit` run, and
  restricted mode denies everything that asks (`specs/headless-cli.md`), so the two cannot be
  combined instead of one silently weakening the other.
- `--json` writes one line: `{ type: "skill-scenario-finished", report, summary }`. The report file
  always carries every scenario.

## Shipped scenarios

Both run against the bundled guide-plugin skills (`shipping-a-pr`, `brainstorming`) and are written
so a scripted model and a real local model can both complete them:

- **`shipping-a-pr-draft`** — the agent loads `shipping-a-pr`, is asked for the pull request title,
  gets the persona's answer, and writes `PR_PLAN.md`. Checked: skill loaded, question asked and
  answered with the scripted value, the file's contents, `git status` shows it, no commit was made.
- **`brainstorming-focus`** — the agent loads `brainstorming`, is asked for the focus area, gets the
  persona's answer, and writes `IDEAS.md`; a follow-up message asks for one more idea. Checked: the
  same way, plus the follow-up turn ran.

Neither expects a commit or a shell write: a headless `edit` run denies those, so a scenario that
required them would be checking the harness, not the skill.

## Verification

- `apps/orvlet-cli/packages/cli/test/eval-skill-scenario.row2227.test.ts`: schema refusals (missing
  fields, unknown expectation, unsafe path, bad budget), both bundled scenarios, persona matching and
  the unmatched-question denial, every expectation kind passing and failing on recorded evidence, and
  the status rules (checks, abort, error).
- `apps/orvlet-cli/packages/cli/test/eval-skill-scenario-harness.row2227.test.ts`: the three budget
  aborts with their reasons, the harness run against a scripted driver (message order, fixture
  repository, evidence, session id), a failed run reported as `error`, and the judge test that
  matters — notes from a judge that claims failure do not change a pass, and notes from a judge that
  claims success do not change a fail. Shared fixtures are in `skill-scenario-fixtures.ts`.
- `apps/orvlet-cli/packages/cli/test/eval-skill-scenario-run.row2227.test.ts`: the built CLI,
  a scripted OpenAI-compatible model on 127.0.0.1 and an isolated home run the bundled scenarios
  through the real headless runtime: the Skill tool loads the bundled skill, the persona's answers
  come back through `permission.resolved`, the workspace and Git checks read real files, and a
  runaway scenario ends `aborted` on the tool-call budget. This proves harness-to-runtime
  integration, not model quality.
- **Real local model run: not done.** Running the bundled scenarios against a user-configured local
  model (record model id, date, statuses, transcript paths) is the missing proof; a scripted-model
  pass must not be reported as a model result.
