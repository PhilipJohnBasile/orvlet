# Hide and pin models, and model-plus-level typing in the picker (row 2081)

Which models the composer's picker offers is the user's choice. Everything here is a presentation filter
over the models the providers already list; no model is removed from a provider, no request changes and no
network call is added.

## Setting

`modelPickerVisibility` application setting: `{ "hidden": [{ providerId, modelId }], "pinned": [...] }`
(`@orvlet/shared/model-picker-visibility`; at most 2,000 entries each, duplicates and damaged entries are
dropped, a damaged value reads as nothing hidden or pinned and never fails the settings file). Saving
nothing hidden and nothing pinned stores `{}`.

## Settings → Model providers → Default models → Visible models

Every model of every provider (the same groups the picker would list) with a **switch** ("Show <model> in
the model picker") and a **pin**, a search field and provider groups that collapse. A group header shows its
model count, or "N of M" while searching. Changes save immediately through the settings service.

## The composer's model picker

- **Hidden models** leave the picker, its **Recent** list and its search. The task's current model is
  always kept (so the trigger and the checkmark never lose it), whatever is hidden.
- **Pinned models** are listed first inside their provider group, in the order they were pinned. A group
  with no model left is not shown.
- **Search**: the menu has a search field (focused when it opens). Typing filters models by every word
  against the model name, id and provider name; the matches show under their provider with a count, and the
  menu's own type-ahead is not triggered by the typed letters. Arrow keys, Escape and Tab keep working.
- **Model plus level**: when the last word is a reasoning level the model declares (or a unique prefix of
  one) and the words before it name models, the menu offers "<model> · <level>" entries first. Choosing one
  selects the model and the level in one step (the same two calls as a Recent model-and-level entry, with the
  same mid-task switch warning).
- Without a query the menu is unchanged: provider groups as submenus, then the leading Recent list.

## Not in this build

The ThinkRail picker collapses provider groups inside the list itself; here the unfiltered menu keeps
provider submenus (collapsed by nature) and the filtered view shows counts. The effort word list comes from
each model's declared levels; levels a model does not declare are never offered.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2081/README.md`.
Not run: a real Electron window with several providers.

## Readiness (row P2-2)

The picker's own list comes from the provider registry, which holds only providers that can serve a request: a cloud provider
with no stored API key is missing from it. So the picker also reads the provider settings view when it opens (once, never
polled) and lists every enabled provider that has at least one model but is not executable under one collapsed **Not ready (N)**
submenu after the ready providers: the provider's name and "Add an API key" (no key and no credential source) or
"Finish setup" (any other gap). Picking a row opens Settings on Model providers. Local servers and the Orvlet Engine are
never probed for the picker, and the engine starts on demand (`specs/orvlet-engine.md`), so they are not reported here.
The footer ends with **Get more models…** (opens the Model library) and then **Manage models**.
Tests: `packages/ui/test/modelReadiness.rowP22.test.ts`; real app: `tests/fixtures/model-picker-readiness-real-app.rowP22.mjs`.

## Resident local models
When the composer model picker opens, it reads Main's cached Orvlet Engine supervisor state once through
`providerSettingsService.getOrvletEngineState()` (read-only: never starts the engine, never polls, and never probes external
local servers). When the engine is running with a resident chat model (`status.model`), matching Orvlet Engine rows (matching
(matching `status.model.id` or an active preset `status.model.alias`, including inside **Recent** and search results) display a subtle
**Loaded** status pill (`bg-success/10 text-success` with a semantic status dot), and the containing provider group carries the
same **Loaded** indicator so zero-cold-start local models are visible before expanding a submenu. Provider-template matching
stays in the pure UI model-selection helpers (`packages/ui/src/lib/`), preserving row 3224 (`specs/multi-ai-chat.md`,
"Capabilities, not names") with zero provider-name literals in `packages/ui/src/v4/composer/`.

## On-open model picker refresh (WS-2F)

Opening the composer model picker (`V4ComposerToolbar` -> `useModelPickerOnOpenRefresh`) schedules a
debounced, non-blocking model-catalog refresh so newly added models, updated provider readiness,
resident local engine state, and installed external harnesses appear without requiring a manual reload
or window restart.

- **Debounce and cooldown:** Opening the picker schedules one refresh after a short debounce (200 ms)
  with a minimum cooldown between completed refreshes (2 s) so rapid open/close toggles never flood
  the Host.
- **Non-blocking and typing-safe:** The picker opens immediately with its cached models and focuses
  the search field without waiting on the refresh. Typing in the composer or search field is never
  blocked or reset when refreshed metadata arrives.
- **Offline and error preservation:** While Work offline is enabled (`offlineMode === true`),
  provider refresh calls are skipped. When a refresh fails due to offline state or a transient Host
  error, the failure is logged and swallowed while preserving all previously cached models and
  selections.
- **Stale in-flight cancellation:** Closing the picker before the debounce fires cancels the pending
  timer. A newer open, workspace switch, or unmount advances a monotonic generation counter and
  aborts any superseded in-flight refresh so stale responses never overwrite newer state.
- **Ownership:** `IProviderSettingsService` / `IModelSelectionService` on the target Host remain the
  sole owners of provider and model state; the UI hook triggers `providerSettingsService.refresh`,
  `modelSelectionReload`, `getView`, `getOrvletEngineState`, and `harnessCatalog.refresh` without
  duplicating provider state.
- **Verification:** `packages/ui/test/modelPickerOnOpenRefresh.ws2f.test.ts`.
