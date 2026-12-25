# Project Parity Ledger

## Goal

The **Project Parity Ledger** turns Orvlet's versioned capability-parity, evidence, and source-audit ledger into a reusable, workspace-scoped application feature. Users can open an existing repository's parity ledger (including Orvlet's own `docs/parity-data/`), create a fresh parity ledger for any new or client project using starter templates, record append-only capability assessments and byte-pinned source audits, launch Orvlet agent tasks directly from open rows, and export a standalone, shareable HTML + JSON ledger bundle for other people.

Related: `specs/git-hardening.md` (hardened Git entry point), `specs/standalone-desktop.md` (local-first desktop boundary), `DESIGN.md` (Clean Pro visual language and semantic type scale).

## Ownership, Workspace Isolation, and Security Boundaries

- **Single owner on Local Host.** The managed service module `packages/services/src/parity-ledger` (`IParityLedgerService`, channel `ServiceChannels.ParityLedger`) owns every ledger read, write, template initialization, clone/import, live disk SHA-256 source verification, and shareable bundle export. It is the only writer of ledger files.
- **Workspace identity isolation.** Every request carries `{ workspacePath, workspaceIdentity? }` and resolves its logical workspace key via `workspaceIdentity?.trim() || workspacePath`. Never merge state across distinct remote identities merely because filesystem paths match. Remote workspace identities that do not reside on the Local Host are refused cleanly with an explicit local-workspace message.
- **Renderer boundary.** `packages/ui/src/parity-ledger` consumes `IParityLedgerService` exclusively through `useOptionalBaseWorkspaceServices()` and React hooks. The renderer never imports Node `fs`, repositories, or runtime implementations.
- **Path containment and hardened Git.** Every workspace file read, pinned source-hash verification, ledger directory resolution, and bundle export validates containment with `realPathStaysInside` / `isPathInsideOrEqual` from `@orvlet/shared/node/realPathContainment` (rejecting path traversal and symlinks escaping the workspace root). Git commit inspection uses `@orvlet/shared/node/hardened-git` exclusively; never spawn `git` directly.
- **Local-first privacy.** No telemetry, external network requests, vendor catalogs, or hidden background sync.

## Storage Layout and Auto-Discovery

1. **Auto-discovery order per workspace:**
   - `<workspace>/.orvlet/parity-ledger/` (default destination for newly created project ledgers).
   - `<workspace>/docs/parity-data/` (full read, replay, audit-verification, append, and export compatibility with existing Orvlet parity ledgers).
   - An explicit workspace-relative `ledgerDir` parameter when opening or initializing a custom location inside the workspace.
2. **Files in a ledger directory:**
   - `ledger.json` (optional metadata; synthesized cleanly when opening legacy `docs/parity-data/` directories, and committed alongside `docs/parity-data/` when present): `{ schemaVersion: 1, projectName, subtitle, description, ownerLabel, createdUTC, updatedUTC, groups, appAliases?, appDisplayNames? }`.
     - `appAliases` maps legacy or raw app identifiers to canonical product names before aggregation, filtering, and comparator matching (for example `"mlx-serve" -> "mlx-serve (ddalcu)"`, `"Antigravity" -> "Antigravity (legacy mixed attribution)"`).
     - `appDisplayNames` maps canonical app keys to human-readable display labels in headings, filters, coverage bars, and task prompts (for example `"AO" -> "Agent Orchestrator"`, `"DSH" -> "DeepSeek Harness"`).
   - `data.json`: baseline rows (`v1`) with stable numeric index IDs (`0..N-1`).
   - `versions.json`: append-only version array (`v1..vK`) containing `id`, `date`, `title`, `notes`, `added`, and `changes`.
   - `comparator-inventory.json`: tracked competitor / reference products (`{ name, group?, type?, url?, website?, repository?, notes? }`).
   - `comparator-mappings.json`: shared comparator feature mappings linked by stable row indices (`rowIndices?: number[]` or single `ledgerRow?: number | null`, plus optional `assessment`, `proposal`, `source`). Status is never independently promoted; it is derived strictly from linked in-scope rows (`Missing > Partial > Blocked on owner > Have > Out of scope`, or `Needs review` when no valid row is linked).
   - `implementation-reviews/part-001.json` (and any ordered shard parts listed in `manifest.json` under `reviewShards` or `files["implementation-reviews/*"]`): delta-encoded (`$delta: 1`) or full source-audit waves pinning `sourceHead`, `reviewedUTC`, optional `scope` (unrecorded scoped IDs count as `Awaiting source audit`), `checks`, `sourceHashes`, and `pendingQA`. Writes and exports delta-encode repeated waves losslessly so multi-hundred-version ledgers stay compact.
   - `manifest.json`: latest `dataVersion`, file sizes, and SHA-256 hashes for integrity verification.
3. **Starter templates for recreating ledgers for other people:**
   - `blank`: clean `v1` ledger ready for custom rows and comparators.
   - `competitive-parity`: pre-seeded groups (`Core workflows`, `Developer experience`, `Security & governance`, `Performance & reliability`), sample comparators, and starter feature rows demonstrating `Have`, `Partial`, `Missing`, and `Blocked on owner`.
   - `client-delivery`: milestone and acceptance-gate template organized around deliverable streams, client prerequisites (`Blocked on owner`), and verifiable acceptance criteria.
   - `release-readiness`: launch-gate checklist covering functional parity, security hardening, accessibility, packaging, and operational sign-off.
4. **Clone / Import:**
   - Users can initialize a workspace ledger by importing a portable JSON bundle or copying structure/comparators from another local ledger directory (validated safely before writing).

## Append-Only Semantics and Live Source Audit Verification

- **Historical immutability.** Creating new rows (`addRows`) or updating assessments (`updateRows`) ALWAYS appends a new version `v(N+1)` to `versions.json` with an ISO `YYYY-MM-DD` date, title, summary notes, and exact row diffs. Existing versions `v1..vN` are never mutated.
- **Requirement revisions.** Changing a row's feature title or acceptance criterion records a `requirementRevision` block preserving the original title, criterion, status, and reason for revision so historical versions replay faithfully.
- **Live disk source verification (`verifySourceAudit`).** Unlike a static HTML export, the Local Host computes live SHA-256 digests of every file pinned in the selected version's source-audit snapshot (within workspace containment) and compares them against recorded `sourceHashes` and current Git `HEAD`, returning per-file status (`verified`, `drifted`, `missing`, `outside-workspace`).
- **Recording a live source-audit wave (`recordSourceAudit`).** Given selected row IDs, integration state, basis, verification checks, pending QA gates, and workspace-relative source file paths, the Local Host hashes the real files on disk, resolves the current Git `HEAD` (when inside a Git repo), appends the audit snapshot, and refreshes `manifest.json`.

- **Storage & local read-cache boundary:**
  - Append-only JSON files inside the workspace (`data.json`, `versions.json`, `ledger.json`, `comparator-inventory.json`, `comparator-mappings.json`, delta-encoded `implementation-reviews/part-*.json`, `manifest.json`) remain the sole Git-friendly source of truth. Never commit binary SQLite databases into the workspace repository.
  - The Local Host adapter maintains a **disposable, fail-open local SQLite read-cache and index** under `~/.orvlet/cache/parity-ledger/` (outside the repository), storing gzip-compressed ledger snapshots alongside indexed latest-row (`ledger_latest_rows`) and version (`ledger_versions_index`) tables keyed by a manifest + file-stat fingerprint. Any source JSON change or write immediately invalidates and refreshes the cache; deleting or disabling the cache has zero effect on correctness.

## Shareable Export Bundle

- `exportBundle` writes a portable, self-contained directory inside a chosen workspace-relative export path (default `.orvlet/parity-ledger-export/<slug>/`, or user-specified relative directory) containing:
  - `index.html`: standalone Clean Pro dark/light/system HTML viewer at full UX parity with Orvlet's own `docs/orvlet-parity-ledger.html`, pre-configured with the project's name, subtitle, description, groups, app aliases/display names, and embedded delta-encoded read-only data bundle so recipients can open `index.html` directly from disk (`file://`) OR serve it over HTTP with zero external CDN dependencies and zero Orvlet installation required. For payloads `>= 32 KiB`, the embedded bundle is gzip-compressed (level 9, base64-encoded) and decompressed in the browser with native `DecompressionStream('gzip')` (shrinking large 1,000+ version ledgers by ~4–5×); smaller payloads embed plain JSON directly for instant zero-async startup. Includes:
    - Sticky header with section jump links, version `<` / select / `>` / `Latest` steppers, `Light | Dark | System` theme switcher, and 1-click **Export JSON** download for re-importing into Orvlet.
    - **Status** 6-tile KPI strip with deltas vs previous version and zero-width-free proportional bar.
    - **Source audit** 4-tile integration strip (respecting `scope` for `Awaiting source audit`) with click-to-filter matrix synchronization.
    - **Open queue** with `Buildable gaps` / `Needs owner` / `All open` segmented tabs, mode-synced status select, app filter, search, complete untruncated remaining gates, and pagination.
    - **Apps & comparators** coverage bars with search, sort (`A–Z` / `Most open` / `Most total` / `Most direct`), direct/shared/open/out-of-scope/review breakdown, hatched `Needs review`, and truthful click-to-filter syncing with `Show comparator mappings`.
    - **Feature matrix** with `#id` exact match & full-text search, group/app/size/sort/source-audit filters, commutative status chips with live counts, `Changed in vN`, `Rows I can act on`, `Show comparator mappings`, collapsible app groups with per-group summaries, and pagination.
    - **Version history** with notes and collapsible categorized `Added` / `Status change` / `Requirement revised` / `Evidence updated` list.
    - **Row Inspector Modal** with **Copy task prompt**, **Copy link** (URL hash deep linking), `Close`, criterion, owner prerequisite, capability evidence + amber `Shared batch audit context` callout, requirement revisions, scope decisions, source audit + checks + pending QA gates + pinned SHA-256 files, and row version history with 1-click `View vN` version jumps.
  - `parity-data/`: full structured JSON files (`ledger.json`, `data.json`, `versions.json`, `comparator-inventory.json`, `comparator-mappings.json`, delta-encoded `implementation-reviews/part-001.json`, `manifest.json`) so recipients can also open or continue the ledger inside their own Orvlet workspace.

## UI Surface and Interaction Contract

- **Entry points:**
  - Sidebar destination **Parity Ledger** (under the primary workbench destinations in `WorkspaceSidebar`).
  - Command Palette command **Open Parity Ledger** (`open-parity-ledger`).
  - Full-page workspace main view `workspaceMainView === "parity-ledger"` rendered inside `AutomationsMainBreadcrumbFrame` + `<PageShell width="wide">`.
- **Clean Pro visual design (`DESIGN.md`):**
  - Continuous desktop canvas with `<PageSection>` 1px hairlines rather than heavy stacked rounded cards.
  - Strictly semantic typography (`text-ui-xl`, `text-ui-lg`, `text-ui-base`, `text-ui-sm`, `text-ui-xs`; zero raw Tailwind `text-sm`/`text-xs`/`text-[Npx]` sizes; `tabular-nums` on every counter and percentage).
  - Orvlet UI primitives (`Button`, `Input`, `Textarea`, `Select`, `SegmentedControl`, `Dialog`, `Badge`, `Empty`, `toast`) — zero native `<select>` elements in product chrome.
- **Core workbench capabilities:**
  1. **Empty / Onboarding Studio** when no ledger exists in the workspace: project metadata form, starter template picker, custom relative directory option, and JSON bundle import.
  2. **Version time-travel header**: project title/badge, `v1..vN` Clean Pro selector, previous/next/latest steppers, **Add row**, **Record source audit**, and **Export for sharing** actions.
  3. **Status KPI strip & proportional bar**: clickable `Ledger assessments`, `Have`, `Partial`, `Missing`, `Blocked on owner`, and `Out of scope` tiles with deltas vs previous version and zero-width-free proportional bar.
  4. **Execution & Live Source Audit section**: 4 integration tiles (`Fully integrated`, `Partly integrated`, `Not integrated`, `Awaiting source audit`), commit HEAD badge, and **Verify pinned files on disk** button showing live `verified / drifted / missing` counts.
  5. **Open Queue**: `SegmentedControl` (`Buildable gaps` / `Needs owner` / `All open`), mode-synced status filter, search, full untruncated remaining acceptance gates, and 1-click **Run as task** button (`onCreateTask` pre-filled with the row's feature, criterion, evidence, and remaining gate).
  6. **Apps & Comparators coverage bars**: search + sort, direct/shared/open/out-of-scope/review breakdown, zero-width-free stacked bars with hatched `Needs review`, click-to-filter synced truthfully with `Show comparator mappings`.
  7. **Feature Matrix**: search (`#id` exact match or full-text), group/app/size/sort/source-audit filters, commutative status & view toggles (`Changed in this version`, `Rows I can act on`, `Show comparator mappings`), collapsible per-app groups, and smooth pagination.
  8. **Version History**: version summary notes plus categorized `Added`, `Status change`, `Requirement revised`, and `Evidence updated` list.
  9. **Row Inspector Dialog / Sheet**: criterion, capability evidence (with amber `Shared batch audit context` callout when an audit basis spans multiple rows), live pinned-file SHA-256 verification badges, row version history with 1-click version jump, **Update assessment** editor (appending `vN+1`), **Copy task prompt**, and **Run as task** button. Every UI surface normalizes raw app names via `meta.appAliases` and renders friendly labels via `meta.appDisplayNames`.

## Native Agent MCP Tools (`orvlet mcp serve`)

Agents running inside Orvlet and connected MCP clients can inspect, audit, version, and export any local workspace's parity ledger through four schema-validated MCP tools in `apps/orvlet-cli/packages/cli/src/mcp-serve/parity-ledger-tools.ts`, registered under progressive `tool_search` category `"projects"`:

- **Single-owner delegation:** Every tool delegates to `IParityLedgerService` (injected via `OrvletMcpServerDeps.parityLedger` or created lazily via `createParityLedgerService()` from `@orvlet/services/node`), preserving single-owner Local Host storage, `workspaceIdentity?.trim() || workspacePath` isolation, remote-identity refusal, symlink-safe path containment, hardened Git reads, and disposable SQLite read-cache invalidation.
- **`parity_ledger_query`** (`readOnlyHint: true`, `destructiveHint: false`): discovers and queries a workspace's parity ledger with optional `version_id`, `row_id`, `status`, `app`, `search`, `open_only`, `limit` (1–100, default 25), and `ledger_dir`. Returns project metadata, version summary, KPI counts, source-audit integration counts, and matching rows (including canonical/display app names and extracted `remainingGate`).
- **`parity_ledger_verify_hashes`** (`readOnlyHint: true`, `destructiveHint: false`): live-verifies every pinned file SHA-256 digest in the selected (or latest) source-audit snapshot against real files on disk and current Git `HEAD`, reporting per-file `verified`, `drifted`, `missing`, or `outside-workspace` results.
- **`parity_ledger_append_version`** (`readOnlyHint: false`, `destructiveHint: false`): appends an immutable `v(N+1)` version (new rows and/or row assessment updates, including `requirementRevision` and `scopeDecision` records) without mutating historical versions `v1..vN`. Requires a live writable caller (`default` or `full-access`); refuses subagents (`isSubagent`) and `plan` / `read-only` callers before touching disk.
- **`parity_ledger_export`** (`readOnlyHint: false`, `destructiveHint: false`): exports a standalone offline-ready Clean Pro HTML (`index.html`, gzip-compressed via native `DecompressionStream('gzip')` for large bundles) + `parity-data/` JSON bundle inside a workspace-contained directory. Requires a live writable caller and refuses subagents and `plan` / `read-only` callers.

## Verification

- `pnpm run spec:lint` passes with 0 findings.
- `pnpm run architecture:check` passes with 0 violations for the managed `parity-ledger` module.
- Unit tests cover ledger replay, append-only versioning, requirement revision history, comparator aggregation, template creation, JSON import, workspace path containment / symlink escape rejection, live SHA-256 verification (verified / drifted / missing), standalone HTML+JSON bundle export, and the 4 `orvlet mcp serve` Parity Ledger agent tools (`apps/orvlet-cli/packages/cli/test/mcp-serve-parity-ledger-tools.row3433.test.ts`).
- React/JSDOM UI tests cover empty onboarding studio creation, live ledger rendering & filtering, commutative filters, row inspector drawer + assessment update appending a new version, **Run as task** handoff, and export trigger.
- In disposable Electron, verify two clean file hashes and then one drift and one deletion.
  Run the edited row as a task. Check that the composer includes the saved gate before Send.
  If the large-task offer appears, choose **Answer directly** and verify that the first task
  request carries the criterion and edited gate. Export the resulting ledger and confirm that
  its offline HTML and JSON carry the new version. For packaged acceptance, pin the real
  executable and app.asar by SHA-256. Record the bundled build metadata and collect renderer
  and Main console errors, page exceptions and RPC failures including warning-level FAIL lines
  throughout the workflow. Check both pipes from spawn, count lines and recognize error-level
  records even without error keywords. Compare the running build ID to the candidate and retain
  only counts and hashes of diagnostics. Any such error fails the check. Use an isolated home, a mock keychain and the scripted local model.
- `pnpm typecheck`, `pnpm run lint`, `node scripts/check-english-source.mjs`, and `node scripts/check-workspace-freshness.mjs --no-fetch` pass cleanly.
