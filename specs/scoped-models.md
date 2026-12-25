# Folder models and model cycling

Two ways to pick a model with less clicking: **folder models** choose a default model (and
optionally a profile) for parts of a project, and **model cycling** switches the current task among
a short list of models with one shortcut. Design references (concepts only): OMP path-scoped model
sets and Pi's scoped model cycling (`--models` with Ctrl+P).

Neither feature is a vendor default or a fallback: every model comes from the user's own list, and
the composer shows each change.

## Folder models

### Rules and storage

- A rule is `{ id, glob, modelSelection?, profileId?, profileName? }`: a glob relative to the
  project folder (`docs/**`, `src/legacy/**/*.ts`) and a model (with its reasoning level) and/or a
  main-agent profile (`specs/agent-profiles.md`). At least one of model or profile is set. Globs use
  `*` (within one folder), `**` (any depth) and `?`; they are validated like automation file
  patterns (relative, no `..`, at most 200 characters). A folder mention `docs/` is matched as the
  path `docs`, and `docs/**` matches `docs` itself too.
- Rules are stored in app settings as `pathModelScopes`, a map from the workspace key
  (`workspaceIdentity?.trim() || workspacePath`) to `{ rules }`, at most 32 rules per project, in the
  user's order. The key is the only lookup: a remote workspace (`remote:ssh:…`, `remote:docker:…`)
  and a local folder with the same path are different keys and never share or merge rules. An
  unreadable entry is dropped without affecting other settings.

### When a rule applies

- A task **targets** a path when the first message of a new task mentions it (an `@` file or folder
  reference). Orvlet tasks have no working subfolder of their own, so a task starts in a folder by
  mentioning that folder (`@docs/`).
- The rule for a draft is the first rule, in the user's order, whose glob matches **every**
  targeted path. With no targeted paths, or when the targets span different rules, no rule applies
  and the draft keeps the project's normal default.
- The new-task composer re-evaluates as the message changes. When the matching rule changes to a
  rule R, R's model (and reasoning level, when the model offers it) and R's profile are applied to
  the draft through the same paths as the model picker and the Profile menu, so the profile's
  permission rules apply unchanged (a folder rule can never reach Full access without the Full
  access confirmation). A rule whose model is no longer configured is skipped with a toast.
- Only transitions apply: the user can change the model or profile afterwards and the choice
  stands; removing the mention does not change the model back. Existing tasks are never changed.
- The composer shows a chip "Folder: docs/**" while a rule applies; its tooltip names the model and
  profile the rule chose.

### Settings

Settings → Model providers → Default models has **Folder models for <project>** when a project is
open: each rule with its glob, model and profile, **Remove**, move up and down, and **Add rule**
(glob, model, optional profile). The page edits only the active workspace's key; with no project
open (or only No project) it says "Open a project to set folder models."

## Model cycling

- **Cycle list**: Settings → Model providers → Default models → **Cycle list**, an ordered list of
  up to 9 model and reasoning-level pairs picked from the configured models (Add, Remove, move up
  and down). Stored in app settings as `modelCycleList`.
- **Shortcut**: `cycleModelForward` (default ⌃. on macOS, Ctrl+. elsewhere) and
  `cycleModelBackward` (no default; bind it in Settings → Shortcuts). Both are window-channel
  entries of `SHORTCUT_COMMANDS`, so they appear in Settings → Shortcuts and pass the conflict
  check. ⌃P (Pi's key) is not used: it is the text system's previous-line key in the composer, and
  Ctrl+P elsewhere is Print and a reserved binding.
- **Order**: entries whose model is no longer configured or is disabled are skipped. The current
  model is matched by provider, model and reasoning level, then by provider and model; forward goes
  to the next entry and wraps, backward to the previous. A current model that is not in the list
  goes to the first entry (backward: the last). With no usable entry the shortcut shows "Add models
  to the cycle list in Settings → Model providers."
- **Scope**: the current task only — the open task's next turn, or the new-task draft. It uses the
  model picker's selection path (model, then reasoning level) without the mid-task switch
  confirmation, because the list itself is the user's choice; each change is announced with the toast
  "Model: <name> (2 of 3)". Nothing happens while an external agent is chosen.

## Verification

- `packages/ui/test/scopedModels.test.ts`: glob matching, first-rule-wins, every-target
  matching, spanning targets, the remote/local identity separation for the same path, stored-value
  parsing that drops bad entries, cycle order forward and backward, wrapping, skipped unusable
  entries, a current model outside the list and reasoning-level matching.
- `packages/ui/test/keyboardNavigation.test.ts`: the new defaults are unique and pass the
  conflict check on both platforms.
- Real app: with two models in the cycle list, ⌃. switches the draft between them with a toast; a
  folder rule `docs/**` selects its model when the draft mentions `@docs/`.
