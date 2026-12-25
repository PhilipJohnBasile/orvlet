# Per-workspace provider switch (row 3182)

## Scope

A provider can be turned off for one project without changing its global provider settings. The
switch is local to the Host that holds the project; remote projects keep their own file on their
own Host. It is a visibility and admission rule, not an account or credential change: the provider's
key, models and global enabled state are untouched.

## Storage

- The Host writes `<storage root>/workspace-providers.json`:
  `{ "version": 1, "projects": { "<workspace key>": { "disabledProviders": ["provider-id"] } } }`.
- The workspace key is `workspaceIdentity?.trim() || workspacePath`, the same key used by other
  per-project settings.
- Only valid provider ids are kept (non-empty, at most 120 characters, no duplicates); at most 500
  projects and 200 disabled providers per project are stored. Turning the last provider back on
  deletes the project entry, so the project follows the global settings again.
- A file that cannot be read or parsed is shown as invalid and is never overwritten silently: the
  settings card and any toggle refuse until the user fixes or removes it.
- `project settings → Providers` writes the file through the Local Host's agent-customization
  service. The file is machine-local and is not part of remote settings sync.

## Picker

- `IModelSelectionService.getView` accepts the project's workspace key. Providers disabled for that
  key are removed from the returned `providers`, and a preferred selection that points at a disabled
  provider is not returned. The main composer passes the key; settings pages that read the global
  catalog without a project keep the full list.
- The picker does not change the task's stored model. A task whose current model belongs to a now
  disabled provider keeps its history; the next run that needs that provider is refused with the
  message below.

## Admission

- Provider request authentication reads the same file before any provider starts. If the request's
  provider is disabled for `resolveWorkspaceKey(request.workspace)`, the request is refused before a
  process, credential or network call:
  `The provider “<id>” is off for this project. Turn it on in Project settings → Providers; queued and delegated work cannot use it while it is off.`
- The check runs for every model request, so a queued message, a delegated follow-up, a subagent, a
  title request or a review in that workspace is refused or uses another provider. A generation
  already streaming when the switch changes finishes; disabling a provider does not cancel it.
- The administrator's managed allow-list is checked first; this switch can only narrow what the
  administrator allows, never widen it.

## Settings card

- The project settings dialog gains a Providers tab for the project whose menu was used. It lists
  the configured providers with an on/off switch, names providers that are also off globally, and
  explains that the change is for this project only.
- Reset to global clears the project entry. Save and read failures are shown in the card; nothing is
  saved silently and no other project's values change.

## Verification

- `packages/shared/test/workspace-model-providers.test.ts`: parse, sanitize, toggle, reset, key
  resolution and invalid-file handling.
- `packages/services/test/workspaceModelProviderStore.test.ts`: a real file round-trip in a
  temporary storage root, including the last-provider reset and the unreadable-file refusal.
- `packages/services/test/workspaceModelProviderSelection.test.ts`: the real model-selection
  service hides a disabled provider for workspace A, keeps it for workspace B, and drops a disabled
  preferred selection.
- `tests/workspace-provider-request-auth.row3182.test.ts`: the real request-auth resolver refuses a
  disabled provider before `start` or a credential read, allows another workspace, and allows an
  enabled provider.
- The project settings dialog is covered by the existing project settings tests; the card's pure
  behavior is the service calls above.
