# Saved filter views

## Goal

Users working across multiple repositories and issue trackers can save named filter views on both the
Pull Requests list (`CrossProjectPullRequestsSection`) and the Unified Issues Hub (`IssuesPage`),
switch between views with one click, see when a selected view's filters have been modified, update
or rename saved views, delete views, or reset back to default filters. All saved views are stored
locally on this device only, with zero network traffic, zero telemetry, and no hosted sync.

## Ownership and boundaries

```text
Filter controls (PR / Issues UI) -> SavedViewsMenu -> useSavedViews (renderer) -> window.localStorage
                                           └── pure schemas, normalization & CRUD (@orvlet/shared/saved-views)
```

- **Shared domain (`packages/shared/src/saved-views.ts`, exported via `@orvlet/shared` and
  `@orvlet/shared/saved-views`)**: pure browser-safe Zod schemas, constants, canonical filter
  normalizers, equality and dirty-state helpers, and immutable CRUD functions (`createSavedView`,
  `updateSavedViewFilters`, `renameSavedView`, `deleteSavedView`). No I/O or DOM dependencies.
- **Renderer state owner (`packages/ui/src/saved-views/useSavedViews.ts`)**: owns local persistence
  for one surface key, cross-window `storage` synchronization, in-window custom event sync, and
  error reporting through the UI `logger` and toast notifications. Deletions invoke
  `purgeLocalStorageResidueSoon` through `IPlatformService` when available so deleted entries do not
  linger on disk (`specs/task-history-deletion.md`).
- **Reusable UI (`packages/ui/src/saved-views/SavedViewsMenu.tsx`)**: keyboard-accessible dropdown
  menu and save/rename dialog built with Orvlet's `DropdownMenu`, `Dialog`, `Button`, `Input`, and
  `Label` primitives, following `DESIGN.md` (`text-ui-*` typography, semantic color tokens,
  `DeferredDropdownMenuItem` for menu-to-dialog handoff, English-only copy).

## Persisted storage schema and limits

Views are stored locally in `window.localStorage` under versioned keys:

- Pull Requests: `orvlet.pullRequests.savedViews.v1`
- Issues: `orvlet.issues.savedViews.v1`

Persisted JSON envelope:

```json
{
  "version": 1,
  "views": [
    {
      "id": "<uuid>",
      "name": "<trimmed 1..80 chars>",
      "filters": { "...": "..." },
      "createdAt": 1763690000000,
      "updatedAt": 1763690000000
    }
  ]
}
```

Limits and validation:

- **Name length**: trimmed, minimum 1 character, maximum `SAVED_VIEW_NAME_MAX_LENGTH` (80) characters.
- **Uniqueness**: names are unique case-insensitively within each surface (Pull Requests and Issues
  are independent namespaces).
- **Maximum views**: up to `SAVED_VIEWS_MAX_COUNT` (50) saved views per surface. Attempting to create
  a 51st view is rejected cleanly with an English validation message.

### Pull Request filter schema (`PullRequestFilterState`)

| Field | Type | Default | Semantics |
| --- | --- | --- | --- |
| `projectKeys` | `string[]` (max 100) | `[]` | Selected project/repository keys (`[]` = all open projects); normalized sorted & deduplicated. |
| `state` | `"open" \| "closed" \| "merged" \| "all"` | `"open"` | Pull request state filter. |
| `involvement` | `"all" \| "authored" \| "reviewing" \| "assigned"` | `"all"` | Viewer involvement filter. |
| `query` | `string` (max 200) | `""` | Trimmed case-insensitive text search across PR title, number, author, and project. |
| `sort` | `"project" \| "updated" \| "number"` | `"project"` | List ordering. |

### Issue filter schema (`IssueFilterState`)

| Field | Type | Default | Semantics |
| --- | --- | --- | --- |
| `tracker` | `"all" \| IssueTrackerKind` | `"all"` | Tracker filter across GitHub, GitLab, Forgejo, Gitea, Azure DevOps, and Linear. |
| `scope` | `string` (max 1024) | `""` | Optional repository or team scope filter (`""` = all scopes). |
| `state` | `"open" \| "closed" \| "all"` | `"open"` | Issue state filter. |
| `labels` | `string[]` (max 25) | `[]` | Label filters; normalized trimmed, sorted, and deduplicated. |
| `assignee` | `string` (max 200) | `""` | Optional assignee login filter. |
| `query` | `string` (max 200) | `""` | Trimmed search query. |
| `sort` | `"updated" \| "created"` | `"updated"` | Sort order. |

## Operations and dirty-state detection

- **Create (`Save current view…`)**: opens the dialog with a suggested name when applicable (for
  example, `"PRs requesting my review"` when involvement is `"reviewing"`), validates name length,
  uniqueness, and max-count limit, persists the normalized current filter state, and selects the new
  view.
- **Apply**: selecting a view from the menu applies its normalized filter state to the surface and
  marks that view active.
- **Dirty-state detection**: `isSavedViewDirty` compares the active view's normalized filters against
  the surface's normalized current filters. When they differ, the menu trigger displays a modified
  marker (`*` with `aria-label="Modified view"`) and the menu reveals **Update saved view**, which
  overwrites the active view's saved filters and clears the modified state.
- **Rename (`Rename view…`)**: opens the dialog prefilled with the active view's name, validates
  uniqueness against all other views, and persists the updated name.
- **Delete (`Delete view`)**: removes the active view from local storage, clears the active view
  selection while keeping current filter inputs intact, and schedules local-storage residue purging.
- **Reset (`Reset to default`)**: available whenever a view is selected or current filters differ
  from defaults; clears the active view selection and restores default filters.

## Integrated surfaces

- **Pull Requests (`packages/ui/src/settings/CrossProjectPullRequestsSection.tsx`)**: exposes state,
  project/repository scope, involvement, search query, sort order, and `SavedViewsMenu`. Existing
  `cross-project-pr-*` test handles and aggregation semantics remain backward-compatible.
- **Unified Issues Hub (`packages/ui/src/issues/IssuesPage.tsx` and `IssuesFiltersBar.tsx`)**:
  exposes search query, state, tracker, repository/team scope, labels, assignee, sort order, and
  `SavedViewsMenu`, passing supported parameters through `IIssueService.list` and applying client
  scope filtering cleanly.

## Failure semantics

- **Corrupt or unrecognized storage**: `parseSavedFilterViews` validates each entry individually with
  Zod, drops invalid or duplicate entries safely, and returns `[]` on malformed JSON while logging a
  warning through the UI `logger`. It never throws or resets unrelated local storage keys.
- **Storage write failure**: if `localStorage.setItem` throws (quota exceeded or storage denied),
  the hook logs via UI `logger.warn`, keeps the save/rename dialog open with the user's entered name
  preserved, and shows an English error toast.

## Verification

- `packages/shared/test/savedViews.test.ts`: Zod schema validation, filter normalization, canonical
  equality and dirty-state detection, CRUD helpers, case-insensitive uniqueness, 80-character name
  limit, 50-view max limit, and corrupt-payload recovery.
- `packages/ui/test/savedViews.test.tsx`: rendered component and integration tests for
  `SavedViewsMenu`, `IssuesPage`, and `CrossProjectPullRequestsSection` covering create, switch,
  dirty-state detection and update, rename, delete, reset to default, storage error handling, and
  persistence round-trip across remounts.
- Static gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, and `pnpm spec:lint`.
