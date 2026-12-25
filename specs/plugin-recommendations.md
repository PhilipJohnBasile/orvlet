# Task-relevant plugin recommendations

Ledger row 963. Extends `plugin-sources.md` and the plugin lifecycle terminology in `CONTEXT.md`.

## Surface and behavior

Settings → Plugins includes **Recommended for your task**. A user supplies a task brief of at most
2,000 characters. Matching happens locally against the existing cached personal-source inventory;
it does not read conversations, transmit the brief, call a model, refresh catalogs or fetch plugin
content. The brief lives only in the mounted view and is cleared when its workspace identity changes
or the view closes. It is never logged or persisted.

Results are individual, not source recommendations. Each result states the plugin name, source
description, matched task terms, declared component kinds, source identity, and the source-declared
license (or **License not declared**). Reasons explicitly describe metadata matches, not a quality,
security or trust endorsement. Matching treats metadata as bounded plain text, never instructions.
Unknown functionality and missing licensing are never invented. A source whose last refresh failed
is excluded until an explicit successful refresh.

**Review plugin** opens that candidate in the existing detail view. It does not install, enable,
configure or create a task. Existing explicit source/installation approvals, detail inspection,
component diagnostics, tool permissions and installation scopes remain authoritative. Opening the
existing detail view can materialize plugin metadata through its existing describe operation; the
recommendation explains that Review may fetch plugin details from the chosen source.

## Ownership and provenance

The plugin runtime remains the source of truth for configured sources and cached catalog entries.
`getPluginsOverview` projects the optional license declared by each cached marketplace entry; it
does not infer a license from a similarly named plugin, publisher or suggested source. Missing and
over-limit declarations are omitted and displayed as unknown. This optional protocol field is
backward compatible with current readers that accept an absent license.

The existing plugin management store owns the loaded inventory. Recommendations are a pure derived
UI projection, with no persistent ranking, dismissal or task state. Candidates must be present in
the current successful overview, uninstalled, and attached to a currently registered personal source.
Bundled/default catalogs, static suggested sources, orphaned installations and candidates whose
source was removed are excluded. Removing a source immediately removes its recommendations once
the existing owner acknowledges the operation; while a source mutation/loading is pending, results
and Review are unavailable. Existing stale-response defenses in the inventory owner remain intact.

The projection accepts inventory only for the current user-scope workspace, keyed by
`workspaceIdentity?.trim() || workspacePath`, and clears results when source availability is unknown.
Neither an older workspace response nor an unknown-source fallback can populate recommendations.
Remote workspace identities remain distinct even when filesystem paths match.

Inventory loads are keyed by workspace identity, scope and the owner's operation revision. Starting
a source or plugin mutation invalidates all earlier success, fallback and error replies. The refresh
after a mutation cannot join a pre-mutation request, so a delayed removed-source response cannot
restore recommendations after removal is acknowledged.

## Matching and bounds

Use deterministic keyword overlap in the plugin's declared name and description. Ignore common
request/connector words, normalize case and small English word suffixes, count each matched term
once per field, weight name matches above description matches, then sort ties by canonical plugin ID.
At least one useful task term must match. State the actual matched terms and declared component
kinds; do not claim a capability solely because a category or publisher happens to match.

Inspect at most 2,000 catalog entries, 256 sources and 8 KiB of metadata per candidate; return at
most six results. Bound task tokens and match reasons. State when the inventory is truncated so a
partial candidate scan is never presented as exhaustive. Source provenance is displayed as plain
text with URL credentials, query and fragment removed, with no implicit image fetch or external link.

## Verification

Focused tests cover relevance/order/reasons, bounded adversarial metadata, no-match behavior,
missing license, same-name plugins from different sources, source removal/failure, installed and
bundled exclusions, workspace isolation, and no network or install side effects. A real disposable
local marketplace fixture must pass through the existing registration/overview adapter, render in
the UI, open the existing review path, survive inventory reload, and disappear after removal.
Report separately whether the UI uses a fixture adapter or a full packaged app; a mocked inventory
alone is not proof of catalog provenance or persistence. No model acceptance is required because
recommendations make no model request.

## Suggested for this folder (row 1893)

A marketplace entry may declare relevance signals:

```json
{ "name": "terraform-helper", "source": "./plugins/terraform-helper",
  "relevance": { "filePatterns": ["**/*.tf"], "cliTools": ["terraform"] } }
```

`filePatterns` are globs (`*`, `**`, `?`; a pattern without `/` names a file anywhere) matched
against the workspace folder's file names; `cliTools` are matched against the executables the
project itself runs: `package.json` scripts, `Makefile` and `justfile` recipes, CI workflow `run:`
steps and Dockerfile `RUN` lines. At most 20 of each, 200 characters each. The scan is bounded (4,000
files, depth 5; `node_modules`, `.git`, build output and hidden folders other than `.github` are not
looked into), runs on the machine that owns the workspace (a remote workspace is scanned on its
Host), reads only a few build/CI files, executes nothing, sends nothing and keeps nothing.

`getPluginsOverview` marks each uninstalled available plugin whose signals match with
`suggestedForFolder`, a short reason per matching signal ("has files matching **/*.tf", "the project
runs terraform"). Settings → Plugins pins those plugins in a **Suggested for this folder** section
above the catalog, with the reasons under each card; it is hidden while searching and when nothing
matches. A match is a hint from metadata the source declared, not an endorsement; installation still
goes through the existing review. Verification:
`apps/orvlet-cli/packages/adapters/test/plugin-relevance-row1893.test.ts`,
`apps/orvlet-cli/packages/bootstrap/test/plugin-suggested-for-folder-row1893.test.ts`,
`packages/ui/test/pluginSuggestedForFolder.row1893.test.tsx` (run with
`--import ./packages/ui/test/assetStubLoader.mjs`, which stubs image imports for node's test runner).
