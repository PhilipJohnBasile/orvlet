# Reviewed agent improvement from feedback

Ledger row 1504. A user who has reviewed a wrong agent result can turn that approved correction into
a versioned regression case and a proposed instruction change, measure the unchanged baseline
against the candidate on held-out evaluation cases, and then adopt the change explicitly or roll it
back. Nothing here trains or changes model weights, edits permissions, publishes anything, or
changes agent behavior without the user's explicit adoption.

The command is `orvlet improve` (apps/orvlet-cli, `src/improve/`). It reuses the evaluation engine
(`specs/evaluations.md`): the same runner, private worktrees, headless agent command, assertions,
transcripts, token and cost accounting.

## Lifecycle

```
orvlet improve propose --feedback <file.json> [--cwd <dir>]
orvlet improve evaluate <id> [--model <provider>/<model>] [--restricted] [--cwd <dir>]
orvlet improve adopt <id> --approve --reviewer <name> [--cwd <dir>]
orvlet improve rollback <id> --reviewer <name> [--cwd <dir>]
orvlet improve show <id> [--json] [--cwd <dir>]
orvlet improve list [--cwd <dir>]
```

Exit codes: 0 success, 1 a completed evaluation whose gate did not pass, 2 a usage, integrity or
refusal error. Every refusal names its reason in English and changes nothing.

### 1. Propose (convert an approved correction)

The feedback file is JSON validated by `improvementFeedbackInputSchema`:

| Field | Meaning |
| --- | --- |
| `title` | 1–120 characters. |
| `approved` | Must be `true`: only a correction the user approved can be converted. |
| `reviewer` | Who approved the correction (free text, 1–80 characters). |
| `task.prompt` | The original task prompt; becomes the regression case prompt. |
| `task.mode` | Optional `build`, `edit` (default) or `plan`; never Full access. |
| `task.timeout` | Optional seconds (10–3600). |
| `sourceRevision` | Optional Git ref of the original run; resolved once to a commit (default `HEAD`). |
| `prediction` | The original (wrong) agent output, kept verbatim. |
| `correction` | The human correction, kept verbatim. |
| `trajectory` | Optional path of the failed run's transcript (`.jsonl`, at most 5 MiB); copied and hashed. |
| `check` | 1–20 evaluation assertions (`specs/evaluations.md`) that decide the outcome independently of the model. |
| `heldOut` | 1–50 names of existing project evaluation cases used as the held-out set. |
| `target` | Project-relative instruction file the change applies to. |
| `instruction` | Optional instruction text to add; defaults to `correction`. |

Conversion is deterministic, not model-written:

- The **regression case** is `{ name: "improvement <id>", prompt: task.prompt, fixture: <source
  commit>, mode, timeout, assertions: check }`. It reproduces the original task at the original
  source revision; its version is the proposal id (a new correction makes a new proposal).
- The **candidate change** appends one section to the target: a blank line, `## Reviewed correction
  <id>` and the instruction text. The candidate bytes always start with the exact base bytes, so
  existing content and any front matter (for example a skill's `allowed-tools`) never change.
- **Allowed targets**: a project `AGENTS.md` or `AGENTS.override.md`, or a `SKILL.md` directly in
  a skill folder under `.orvlet/skills/` or `.agents/skills/`. It must be a regular file inside the
  project (no symbolic link, no `..`). Settings, permission, hook, MCP, plugin and any other files
  are refused. An `AGENTS.md` shadowed by an `AGENTS.override.md` in the same folder is refused
  because the change would have no effect.
- Held-out names must exist, must not include the regression case, and every held-out case's
  definition is hashed into the proposal so the set cannot be swapped after the fact.
- Instruction text is text: it cannot grant a tool, mode or approval. Permission enforcement stays
  with the runtime, and the regression case can never select Full access.

Stored in `<project>/.orvlet/improvements/<id>/` (`id` = `imp-<yyyymmdd>-<8 hex>`):
`feedback.json` (the input with the resolved source commit, verbatim prediction and correction),
`trajectory.jsonl` (optional), `regression-case.json`, `target.base` and `target.candidate` (exact
bytes), `change.diff` (reviewable unified diff), `proposal.json` (target, hashes, held-out hashes,
case hash), `evaluation-<n>.json` and `audit.jsonl`.

### 2. Evaluate (held-out baseline and candidate)

- Refused unless the improvement verifies (below) and the target's current bytes still equal
  `target.base` (otherwise the proposal is stale and must be proposed again), and every held-out
  case still exists with its recorded definition hash.
- The cases are the regression case plus the held-out cases, each fixture pinned to a commit once.
  Both conditions run every case with the same models, modes, restricted setting, assertions and
  scheduling, in separate private worktrees. Before each agent starts, the evaluator writes the
  target into the worktree: `target.base` for the baseline, `target.candidate` for the candidate,
  and checks the written hash. Candidate runs first, then baseline. The project's own files are
  never written by evaluation.
- **Gate** (`decideImprovementGate`), all required:
  1. Every result in both conditions is determinate (`passed`, `failed` or `timeout`); an `error`
     or `cancelled` result makes the evaluation inconclusive.
  2. The baseline does **not** pass the regression case (the failure is reproduced; a change that
     shows no measured improvement is not adoptable).
  3. The candidate passes the regression case.
  4. No held-out regression: every held-out case the baseline passed, the candidate passes too.
- The report shows per-condition pass counts on the regression and held-out cases, each changed
  status, token totals and known cost (unknown prices stay unknown, never zero). It is written to
  `evaluation-<n>.json` with the model ids, fixture commits, base and candidate hashes and the gate
  decision. A model's self-report is never read; outcomes come only from the assertions.

### 3. Adopt (explicit) and 4. Roll back

- `adopt` requires `--approve` and `--reviewer`. Without `--approve` it prints the diff and the
  latest gate and changes nothing. It is refused unless the latest evaluation passed its gate for
  the current base and candidate hashes and the target still equals `target.base`. It then writes
  `target.candidate` to the target (temporary file and rename, mode kept) and adds the regression
  case as `.orvlet/evals/improvement-<id>.yaml` (JSON text, which YAML reads; never overwriting a
  file), so later `orvlet eval` runs keep checking it.
- `rollback` requires `--reviewer` and a currently adopted improvement. It is refused when the
  target was edited after adoption (its bytes differ from `target.candidate`); otherwise it restores
  `target.base` exactly and removes the regression case file if it is unchanged. The result is
  verified by hash before the event is recorded.
- Neither command commits, pushes, publishes, changes settings or permissions, or touches any file
  other than the target and the regression case file.

## Audit history

`audit.jsonl` is append-only. Each event (`proposed`, `evaluated`, `adopted`, `rolled-back`) holds
the time, actor (reviewer, when given), the hashes of the files it relates to, `previousHash` and
`hash` = SHA-256 of the canonical event without `hash`. Every command first verifies the whole
chain, every artifact file against the hashes recorded in `proposed`, and each `evaluation-<n>.json`
against its `evaluated` event. The chain head and event count are mirrored in the CLI's private
storage (`<storage root>/improvements/<project key>/<id>.json`); a project record without a
matching private head (hand-made or rewritten) is refused. This is tamper-evident against edits of
the project files, not a defense against someone who can rewrite both the project and private
storage.

Status is derived from the history: `proposed`, `evaluated` (with the latest gate), `adopted`,
`rolled-back`. A rolled-back improvement may be evaluated and adopted again; each step appends.

## Verification

- `apps/orvlet-cli/packages/cli/test/improve.row1504.test.ts`: conversion, target refusal
  (settings, symlink, shadowed `AGENTS.md`, outside project), held-out validation, append-only
  candidate, gate decisions, audit tamper detection (artifact, chain, private head), stale base,
  adopt without `--approve`, adopt before a passing gate, rollback after a post-adoption edit, and
  that propose/evaluate/adopt/rollback leave settings and Git history unchanged.
- Real path: the built CLI against a real local model served by `llama-server` on loopback in a
  disposable HOME and Git project (`scripts/verify-improvement-real-model.mjs`). Receipt:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1504/`.
