# Skill catalog live refresh and append-only deltas (rows 2082, 3322)

A task reads its skill catalog when its first turn starts (`specs/reload-command.md`). A skill turned off
or on in Settings, added, removed or edited on disk afterwards used to need `/reload` or a new task.
Row 2082 refreshed the catalog at the task's idle point; row #3322 replaces per-turn disk scanning with
a `WatchedSource`-backed live in-memory catalog and append-only `skillsListingDelta` announcements that
keep the leading provider prompt cache intact.

## Behaviour (row 2082 idle refresh)

- At the start of each turn of a task whose context was already initialised
  (`turn-command-preparation.ts`, next to the memory refresh), the runtime reads the skill catalog again
  through the skill port for the task's workspace (`refreshSkillCatalogAtIdle`,
  `core/src/runtime/methods/skill-catalog-refresh.ts`).
- The catalog is replaced **only when it differs** (`skillCatalogSignature`: names, qualified names, paths,
  descriptions, when-to-use text, auto-load safety and policy, order ignored).
- A failed read keeps the previous catalog (a warning without file contents is logged); nothing is reported as
  removed. Subagents and workflow actors keep the catalog they started with.
- Skills turned off or on in Settings (`skill.<path>.enable = false`) are excluded by the skill
  adapter's `disabledPathsProvider`, which re-reads overrides on every discovery.
- `/reload` is unchanged and still re-reads instructions, memory and extension context too.

## Live `WatchedSource` skill catalog and append-only `skillsListingDelta` (row 3322)

### Single state owner & zero per-step disk I/O

- `apps/orvlet-cli/packages/adapters/src/skills/live-catalog.ts` owns the process-level refcounted
  `SkillLoadOutcome` snapshot (`createLiveSkillCatalogRegistry` / `createLiveSkillCatalogSource` /
  `createLiveCatalogSkillPort`), wired into bootstrap by
  `apps/orvlet-cli/packages/bootstrap/src/app/dynamic-skill-catalog.ts`.
- `discoverSkills()` and `currentCatalog()` read the adopted in-memory snapshot directly with zero
  per-step filesystem I/O. Sessions with identical loader inputs share one `WatchedSource` entry;
  acquiring a view flushes once so a newly opened session immediately observes the latest disk state,
  and releasing the final view closes every watcher deterministically.
- Every live reload and `flush()` strictly honors Orvlet's `disabledPathsProvider`, fixed disabled
  paths (including the dynamic-workflow gate), `skillOverrides` from user/project configuration, and
  `excludedPluginIds`. A throwing `disabledPathsProvider` retains the last known disabled set rather
  than re-enabling disabled skills.

### O(1) bounded watch scope

- The live catalog uses the shared depth-0 `WatchedSource` primitive (`adapters/src/watch/watched-source.ts`,
  300 ms trailing debounce, 1 s bind-timeout circuit breaker, 2-error per-inode cutoff, explicit
  `maxWatchers` ceiling, and structured `health()` diagnostics).
- Watched targets are bounded and independent of installed plugin or skill count:
  - Non-plugin, non-bundled skill roots as depth-0 directory entries (filtered by
    `shouldWalkSkillDirectoryEntry`, ignoring dot-entries and `node_modules`) plus each root's own
    `SKILL.md` file path.
  - User and project configuration files (including missing candidates within workspace/home bounds).
  - Plugin commit points only (`installed_plugins.json` and the official bundled marketplace
    partition `bundled-marketplace.json`). Cached plugin directories, official plugin directories,
    individual nested `SKILL.md` files, and bundled skill roots are never watched.

### Flush-on-miss and plugin symlink containment (`O_NOFOLLOW`)

- `loadSkill()` looks up the requested skill by `name` or `qualifiedName` in the in-memory snapshot
  first.
- Before reading a plugin skill's `SKILL.md`, the adapter re-runs the plugin scan rule
  (`scanSkillFilesUnderRoot(..., { followSymbolicLinks: false })`), verifies via `lstat` and
  `realpath` that the plugin root, skill directory, and `SKILL.md` are non-symlinks contained within
  the plugin root, and opens the file with `O_NOFOLLOW` so a post-snapshot symlink swap fails closed
  instead of leaking files outside the plugin root. User and project skills retain symlink import
  support.
- On a snapshot miss, a deleted `SKILL.md` (`ENOENT`), or a plugin containment failure, `loadSkill()`
  checks `AbortSignal`, calls `source.flush()` once to coalesce any pending write inside the debounce
  window, re-checks `AbortSignal`, and re-evaluates the snapshot once before throwing
  `SkillNotFoundError` (`Skill not found: <name>`).

### Append-only `skillsListingDelta` (prompt-cache preservation)

An interactive desktop app owns its watched catalog for the lifetime of the agent session.
It preserves skill selection, profile and plugin restrictions, inline skills and usage recording.
An explicitly supplied skill port remains authoritative. The model step consumes the adopted
snapshot and appends a delta to history before sending the request. Closing the app releases its
watchers, including when startup fails after the catalog has been created.

- `apps/orvlet-cli/packages/core/src/skills/live-listing-delta.ts` computes a 16-hex-char SHA-256
  fingerprint for each canonical formatted skill line (before budget degradation, so budget
  truncation never causes spurious re-emission).
- On each turn/step or post-compact boundary, `collectSkillsListingDelta()` replays validated
  `metadata.skillsListingDelta.fingerprints` from existing `skills_listing` attachments in history
  and emits a new append-only `skills_listing` attachment containing **only** skills whose
  fingerprints have not yet been announced. Earlier `skills_listing` messages are never rewritten in
  place, keeping provider prompt-cache prefixes byte-stable.
- Deleted skills emit no removal attachment (handled deterministically on invocation via
  flush-on-miss); restoring a skill with identical content produces the same fingerprint and emits
  nothing. Modifying a skill's description, `when_to_use`, path, or qualified name yields a new
  fingerprint and appends that updated line.
- When `Skill` is absent from the offered tool list, no attachment is emitted. Malformed or legacy
  records without a valid `skillsListingDelta` are ignored on replay so upgraded sessions emit one
  clean catch-up listing.

## Live toggles and the Skills badge (built, not yet proven in the app)

- Skills turned off or on in Settings: the skill adapter takes a `disabledPathsProvider` that re-reads the skill
  overrides from the config files at every discovery, so the toggle reaches an open task at its next turn.
- Extensions turned off or on in Settings: the task's extension session re-reads the extension settings at the idle
  point (`RuntimeExtensionPort.refresh`). Tools, commands and context of a disabled extension are withheld
  (`refreshRuntimeExtensionToolsAtIdle` unregisters them); switching it back on registers the same definitions again;
  an extension enabled for the first time is loaded then. Event handlers captured when the task started stop firing
  while their extension is off.
- The composer has a **Skills** button (`V4ComposerSkillsButton`) that lists the task's skills and shows a badge when a
  skill folder (`.orvlet/skills` of the workspace or user) changed on disk (`ISkillsService.roots` + file watcher);
  opening the list clears it.

## Acceptance scenarios (row 3322)

1. Repeated `discoverSkills()` calls against `createLiveCatalogSkillPort` return the adopted
   in-memory snapshot with zero additional directory scans until a watched event or `flush()` occurs.
2. Adding a new skill directory triggers a debounced reload; calling `loadSkill()` before the
   debounce fires flushes once and returns the skill body.
3. Toggling a skill off via `disabledPathsProvider` removes it on reload/flush; a throwing provider
   preserves the previous disabled set.
4. Replacing a plugin skill's `SKILL.md` (or directory) with a symlink pointing outside the plugin
   root after initial discovery is rejected on `loadSkill()` (`O_NOFOLLOW` + containment re-check),
   while user-level symlinked skills continue to load.
5. `collectSkillsListingDelta()` emits the full listing once, emits `undefined` when unchanged,
   appends only new/changed lines on additions/edits without mutating prior entries, omits deletions,
   suppresses emission when `Skill` is absent from offered tools, and handles post-compact replay.

## Not run
- The real Electron proof (`tests/fixtures/skill-extension-live-real-app.row2082.mjs`) is written; its 2026-10-30
  run confirmed the cause: the first request offers `ToolSearch` and not `ext__hello__ping`, which is the
  documented deferral of extension tools behind tool search (`specs/extensions.md`), not a missing extension.
  The fixture's first assertion still expects the tool to be offered directly, so the toggle, restore and badge
  steps have not been exercised. See `docs/parity-workstreams/receipts/w6-20261030/2082/README.md`.
