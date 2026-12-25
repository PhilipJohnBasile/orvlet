# Portable Orvlet repair workflow

Orvlet owns a provider-neutral repair workflow adapted from Agystack's MIT-licensed verification loop. The app route remains the single LocalHost TaskLoopManager described in task-loops.md. Portable assistant skills use the selected assistant's existing tools and conversation; they create no separate task daemon, run owner, model selection, permission policy or background scheduler.

The canonical portable skill is .agents/skills/orvlet-repair/SKILL.md. Orvlet, Codex and Antigravity can discover workspace agent skills there. A local export creates a self-contained skill plugin for exactly one of Orvlet, Codex, Claude Code or Antigravity. Generated adapters share the exact canonical skill and license bytes. Claude Code uses its native plugin manifest and namespaced skill command; Codex uses portable Agent Plugins metadata and its supported compatibility manifest; Orvlet uses its current plugin manifest; Antigravity uses its native name/description manifest; release and license metadata remain in the verified export manifest and accompanying notices. No generated adapter installs or enables itself.

A repair starts with an existing exact check before edits. Initial success ends without a repair edit. Failure becomes observed ordinary task content and grants no permissions. Keep the selected check, arguments, cwd, meaningful fixtures and mathematical thresholds; modify an obsolete oracle only when the specification independently establishes the intended behavior, retaining the adverse evidence and any remaining original gates. Perform bounded edits, rerun that check and affected dependencies, and stop on success, exhausted attempts, cancellation or an unavailable prerequisite. Parallel workers require existing authorization and disjoint ownership; one integration writer runs checks on the combined candidate.

Record actual exit, stdout/stderr, source observations and verification limits in the current assistant's history. A HEAD or status observation is not a full source-byte fingerprint. Source controls, actual app/model behavior and restart acceptance remain separate. The portable workflow does not promise the app's encrypted receipt store in another assistant, and never resumes a loop automatically. Stop uses the assistant's existing cancellation semantics; an already-dispatched request may finish, but no subsequent repair work begins.

The exporter is an offline Node script using asynchronous filesystem operations. Require an explicit supported target and absolute output directory. Read and confine fixed inputs to the canonical skill directory, then create a new output directory exclusively. Never overwrite an existing output, execute a generated instruction, modify assistant settings, install dependencies, contact a service, copy credentials or remove a partial export. Write a completion manifest only after every exported file has been read back and hashed; it qualifies those exported bytes only.

Preserve the repository's Apache-2.0 license and both original Agystack copyright notices under its MIT license. Notices pin the reviewed upstream commit and identify the local scheduling/task adaptations. Export release labels follow year.month.day.dailyRevision, initially 2026.10.5.1. Native schemas that permit a version retain that label. Antigravity's narrow plugin schema receives only name and description. OpenAI public-directory submission requires semantic versioning, so these local exports do not claim submission qualification. Native format validation, independent skill use, installed assistant discovery and actual app/provider/restart acceptance are distinct gates. A successful file export is not proof that an assistant loaded or followed it.

Orvlet route acceptance: `tests/fixtures/row1456-desktop-repair.ts` (one operator holding the
Electron lock; `ORVLET_FIXTURE_OUTPUT=<new dir>`) runs the unpackaged app, its Local Host
TaskLoopManager and the built agent with `--use-mock-keychain` in a disposable profile against a
scripted keyless OpenAI-compatible model on 127.0.0.1. From the composer, `/repair --check "sh
check.sh" --times 3 …` opens the existing confirmation dialog with the exact command; the initial
check fails (exit 3) before any agent turn, its stderr reaches the ordinary task as input, the
scripted turn writes the fix in Edit automatically, the unchanged check passes and the loop ends
passed. After relaunching the same profile, the dialog's saved repair history shows run started,
the failed initial check, the passing after-turn check and passed, with no model request, loop or
turn started. A scripted model is not model inference; Codex, Claude Code and Antigravity forward
use and a live configured provider remain separate gates.

Real local model: `tests/fixtures/row1456-desktop-repair-local-model.ts` runs the same Orvlet route
with real inference. The installed Orvlet Engine serves an MLX model folder that is already on disk
(read only) on 127.0.0.1 (`tests/fixtures/local-engine-endpoint.ts`; a loopback proxy adds the
engine's per-run token so the disposable profile's provider stays keyless). The model's own turn
repairs the observed failure and the unchanged check passes; Stop during the model's repair turn
lets the already-sent turn finish but starts no further check or repair prompt; after relaunch the
saved history shows both runs (passed, stopped) without starting a turn.

Control paths: `tests/fixtures/row1456-desktop-repair-paths.ts` (scripted model) covers Stop while
the initial check runs (the check process is aborted, no agent turn), Plan mode (the repair turn
cannot write and the iteration limit ends the loop), a token budget (the loop stops before the
iteration limit; it reads cumulative usage, `specs/task-loops.md` "Budget"), a project Ask rule
(the loop pauses before the check until Run check) and a project Deny rule (Start is disabled).

Export refresh (2026-10-19): all four targets were re-exported with
`scripts/export-repair-workflow.mjs` and every exported `SKILL.md` matched
the canonical SHA-256 (`e0552309…`). Codex and Claude Code CLIs are
installed on the evidence Mac. This qualifies the
exported bytes only; forward use inside each assistant remains a separate
gate (`docs/parity-workstreams/research-qualification-2026-10-19.md`).
The 2026-10-19 note that Antigravity was absent was wrong: it checked only
`command -v antigravity`. The evidence Mac has `/Applications/Antigravity.app`
and the `agy` CLI (`/opt/homebrew/bin/agy`). Antigravity has not yet validated
the current export as a native plugin.

Refresh (2026-10-20, `docs/parity-workstreams/receipts/1456-closeout-20261020/`):
the export gates and the two real-app routes above (real local model and
control paths) were re-run on current main. Verified repair memory
(`specs/verified-repair-memory.md`) was at its default (off) in those
profiles.
