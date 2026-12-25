# Doctor repairs: model-proposed, user-applied, undoable

Ledger row 1632. Extends `/doctor` (`specs/context-and-doctor.md`). After the Doctor dialog shows
its report, **Analyse with model** asks the selected model which known repairs fit the report. The
model can only choose from a bounded catalog; each proposal shows exactly what it changes, runs only
when the user presses **Apply**, and records an undo entry that **Undo** reverses. The model never
runs commands from this flow and nothing it writes is executed.

## Repair catalog

Every entry is a Host operation on settings the Host already owns. Its eligibility is computed
from the Host's own facts at analysis time and again at apply time; a proposal for an entry that
is not eligible now is refused.

| Id | Eligible when | Change | Undo |
|---|---|---|---|
| `enable-default-model` | the default chat model is turned off in its provider | turns that model on | turns it off again |
| `enable-default-provider` | the default chat model's provider is turned off | turns that provider on | turns it off again |
| `choose-default-model` | the default chat model is unusable (provider missing or off, model missing or off); target = one enabled model of an enabled provider | sets the default chat model to the target | restores the previous default |
| `clear-default-model` | the default chat model is unusable | removes the default, so new tasks use the first available model | restores the previous default |

| `clear-cache` | a cache the Host registers by id holds files (today: `storage-preparation`, the storage preparation compile cache under `<data root>/v2/cache/`); target = the cache id, never a path | moves the cache folder to `<data root>/doctor/set-aside/<entry id>/`; Orvlet rebuilds it when needed | moves it back, refused when the cache was rebuilt since |
| `remove-stale-folder-trust` | `~/.orvlet/cli/folder-trust.json` trusts a local absolute path that no longer exists (remote workspace identities are never checked against this disk; untrusted entries are left alone); target = that key | removes that one entry | restores the exact entry, refused when the key was decided again since |

The catalog is closed: adding an entry is a code and spec change. Re-registering native helpers
(the Finder service, login items) is not in the catalog: those are owned by Main, not the Host.

The Host computes the cache and folder trust facts itself (bounded walk of at most 20,000 files per
cache) and adds them to the prompt as "Other findings", because the doctor report has no line for
them. A set-aside cache is deleted when its entry is undone or leaves the 50-entry journal.

## Settings → Diagnostics → System Doctor

The same checks and repairs are reachable without a slash command (row 2676): Settings → Diagnostics
starts with a **System Doctor** card. **Run checks** runs the Host's checks (nothing runs until the
button is pressed), the card lists every check and its fix, and the **Analyse with model** panel is
the one the `/doctor` dialog shows: proposals name the exact change, **Apply** is the only way one
runs, and the journal's **Undo** reverses an applied entry. The card needs the active project; with
no project open the checks still run against the Host's own facts. Real app:
`tests/fixtures/system-doctor-real-app.row2676.mjs`.

## Analysis

`ISystemService.analyzeDoctorReport({ workspacePath, workspaceIdentity? })` runs on the Host that
runs the workspace's agent:

1. It runs the doctor checks itself (the renderer's copy of the report is never trusted) and
   computes the eligible catalog entries with their concrete targets.
2. With no eligible entry it returns no proposals and does not call a model.
3. Otherwise it sends one request to the selected model (the chat model the Host would use for a new
   task, `ModelSelection` preferred selection; the result names it) through the workspace agent's
   one-shot text generation, the same path commit messages use. The prompt holds the report's
   check titles, statuses, details and fixes (no credentials: the report never contains them) and
   the eligible entries as `id` + target + one-line description, and asks for JSON only:
   `{"proposals":[{"repair":"<id>","target":"<target key>","reason":"<one sentence>"}]}`.
4. The reply is parsed strictly. Each proposal whose `repair` and `target` match an eligible entry is
   offered with the model's reason (one line, at most 300 characters, shown as the model's words).
   Everything else is **refused** and listed as such: an unknown id, a target that is not offered,
   a command or shell text in place of an id, and a reply that is not the JSON shape (then nothing
   is offered). Duplicate proposals are offered once.

A failed model call is reported in place; the report stays usable.

## Apply and undo

`applyDoctorRepair({ workspacePath, workspaceIdentity?, repair, target })` re-runs the eligibility
check for that entry and refuses a stale one ("This repair no longer applies. Run the checks
again."). It then makes the change and appends an undo entry to the Host's journal
(`<data root>/doctor/repair-journal.json`, mode 0600, at most 50 entries): id, repair, target,
applied time, the previous value and the new value. It returns the entry.

`undoDoctorRepair({ entryId })` restores the previous value only when the current value still equals
the value the repair set; otherwise it refuses ("This setting changed after the repair; Undo would
overwrite that change."). A successful undo marks the entry undone; an entry is undone at most once.
`listDoctorRepairs()` returns the journal, newest first. The dialog runs the checks again after each
apply and undo.

There is no automatic apply, retry or background repair.

## CLI: `orvlet doctor --analyse`

`orvlet doctor --analyse [--model <provider>/<model>] [--json]` (`--analyze` is accepted) opens a
headless agent app on the working directory (the same opener as `orvlet review`: the project's
`.env`, the provider registry, a broker that denies every prompt), runs the CLI's own `/doctor`
checks, computes the eligible catalog entries from the CLI's facts and, only when one is eligible,
sends the same `buildDoctorRepairPrompt` request once to the selected model (`--model`, otherwise
the session's selected model) through `generateWorkspaceText` with a 2-minute limit. The reply is
parsed by the same strict `parseDoctorRepairReply`. It prints the doctor report, then each offered
proposal (title, repair id and target, the exact change, the model's reason) and each refusal with
its reason; `--json` prints `{ report, analysis }`. With nothing eligible it prints that no model was
asked and makes no model call.

The CLI analysis is read-only: it changes no setting and writes no journal. Apply and Undo stay in
the desktop Doctor dialog, the single owner of the journal. The CLI's facts come from its resolved
provider registry, which holds only usable providers and models, so a turned-off default model or
provider appears there as missing: the CLI offers `choose-default-model` and `clear-default-model`
for it, never the two `enable-*` entries.

## Verification

- `tests/doctor-repairs.row1632.test.ts`: catalog eligibility from seeded facts, strict parsing
  (valid, unknown id, shell command, ineligible target, malformed reply, duplicates), apply with a
  journal entry, the doctor check passing afterwards, undo restoring the broken value, stale apply
  and stale undo refused, no model call when nothing is eligible.
- `tests/doctor-repairs.row1632.electron.mjs`: the real desktop app with a seeded profile whose
  default model is turned off and a scripted local model: the Doctor dialog's Analyse proposes the
  matching repair, Apply fixes it and the default-model check passes, Undo restores the broken
  value, and a reply naming a command is refused.
- `apps/orvlet-cli/packages/cli/test/doctor-analyse.row1632.test.ts`: the built CLI in an isolated
  home with a scripted model: a default model that no longer exists gets the model's
  `choose-default-model` proposal, a shell command and an ineligible target are refused, the
  provider config is byte-identical afterwards, exactly one analysis request is sent, and a healthy
  setup sends none.
