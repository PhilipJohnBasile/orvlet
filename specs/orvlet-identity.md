# Orvlet product identity

## Behavior and ownership

Orvlet is the public desktop and command-line identity of this independent fork.
The desktop packaging identity module owns installer IDs/names. The runtime identity
module owns the process display name and the selection of existing Electron storage.
CLI manifests, help, and generated executable names use `orvlet`.

The name is Orvlet throughout the product: workspace package names and imports, exported
identifiers, source and asset file names, environment variables, data paths, protocol and
channel ids, plugin ids, message ids and metric names. No first-party surface is expected to
carry the pre-rename spelling.

No new authentication, entitlement, network dependency, or storage owner is introduced.
Product-facing repository destinations — documentation links, badges, help/issue links,
and packaged help configuration — point at `https://github.com/PhilipJohnBasile/Orvlet`,
which is where this independent repository lives. Historical ZCode provenance and the
pre-import commit history remain attributed to `PhilipJohnBasile/ZCode` and are not
restored, rewritten, or presented as this repository's history.

## Compatibility boundary

Orvlet no longer reads anything of its own under the pre-rename (ZCode) spelling. The owner's existing data was
adopted into `{dataBaseDir}/.orvlet` by earlier builds, so the adoption code is gone:

- Data root: only `{dataBaseDir}/.orvlet` is used. A `.zcode` directory is neither renamed nor read.
- Electron profiles: only the `Orvlet`, `Orvlet Dev` and `Orvlet Preview` profile directories are used.
- Environment: only `ORVLET_*` variables are read; `ZCODE_*` variables (including
  `ZCODE_DESKTOP_*` identity overrides and `ZCODE_DATA_BASE_DIR`) are ignored.
- Deep links: only `orvlet://` is registered, generated and routed; `zcode://` is not claimed.
  Only a packaged build registers itself as the operating system's default `orvlet://` handler, and
  only when it is not already the default. A development launch never takes the handler from the
  installed app unless `ORVLET_REGISTER_PROTOCOL_HANDLER=1` is set
  (`packages/desktop/src/main/desktopProtocolClientRegistration.ts`,
  `tests/desktop-protocol-client-registration.test.ts`).
- Plugin ids: only `orvlet-plugins-official` is the official marketplace id.
- Stored records: provider/model config extensions, tool metadata (`_meta`) and error payloads are
  read only under the `orvlet` key; the agent provider id is only `orvlet`; theme ids are only the
  `orvlet-*`, `light`, `dark` and `system` values, and an unrecognised stored theme falls back to the
  default theme.
- `.orvletignore` section markers are matched only in their current spelling; a file without them is
  rebuilt as before.

### Exception: importing conversations from an installed ZCode

The conversation import wizard (`specs/conversation-import-wizard.md`, sixth and seventh slices) reads
another application's data the way it reads Codex and Claude Code data: the user's own ZCode install
under their home directory, never Orvlet's data root. That is the only exception to the boundary above,
and it is narrow (coordinator decision 2026-10-24, consistent with the owner's direction to keep readers
of existing user data):

- The legacy data paths (`~/.zcode/v2/sessions`, `~/.zcode-bak/v2/sessions`, `~/.zcode/cli/db/db.sqlite`)
  appear only in the conversation-import reader: `packages/services/src/orvlet-agent/claudeCodeSessionDiscovery.ts`
  (the default roots), `packages/services/src/orvlet-agent/zcodeSessionDatabase.ts` (the read-only private-copy
  database reader) and `packages/shared/src/conversation-import-sources.ts` (the strict converters). They are
  read only, from a preview the user confirms, and are never written, renamed, adopted as a data root or used
  for any other feature.
- The name `ZCode` is shown only as an import-source label: the source picker option, the wizard's source
  wording, the onboarding conversation-import step description, and the `source.app` / `zcode` source kind
  recorded on an imported task bundle. It is never used as a product name, brand, logo, provider, theme or
  account wording, and the other upstream names (Z.ai, Zhipu, GLM, BigModel) never appear in that copy.
- The import wizard's own plumbing (the wizard service, its staging helpers, the adapter's injectable source
  roots and the shared wizard contract) may name the `zcode` source kind; nothing else may.
- `tests/orvlet-identity.test.mjs` enforces each rule: the reader set is the only place the legacy paths
  occur, the label files may contain only the `ZCode` label, and the message catalog may name it only in the
  listed import-step keys.

### One-time data migration

Stored values written under the old spelling are rewritten once, in place, so existing data keeps working
after the readers were removed. Nothing is deleted without a backup and no unrelated value changes.

- Owner and timing: each window's local Host runs the file migration at the start of local database
  startup, before the tasks index and session databases are prepared and before any service reads the
  files. It is idempotent: a file with nothing left to rewrite is not touched, so a second start is a
  no-op. It logs one line per rewritten file with counts, never values. The standalone `orvlet` CLI does
  not run the file migration (its session-store migration below does run); starting the desktop app once
  performs it.
- Files under `{dataBaseDir}/.orvlet`, each with only the rules that apply to it:
  - `v2/config.json` (ZCode-era provider config): a `zcode` extension key on a provider entry
    (`provider.<id>`) or model entry (`provider.<id>.models.<id>`) becomes `orvlet`. No current code
    path reads this file (see "Removed rather than renamed" below); the rewrite is kept because it is
    harmless, idempotent and already recorded, and it leaves the file consistent for manual recovery.
  - `v2/sessions/**/*.json` (legacy task snapshots): a `zcode` key directly under `_meta` or `data`
    becomes `orvlet`, and a `provider` value `glm` becomes `orvlet`.
  - `v2/setting.json`: a `theme` value `zai-dark`/`zai-light` becomes `orvlet-dark`/`orvlet-light`, and
    plugin ids are rewritten as below.
  - `cli/config.json` and `cli/plugins/installed_plugins.json`: the marketplace id
    `zcode-plugins-official`, alone or as the `@marketplace` suffix of a plugin id, as a value or a key,
    becomes `orvlet-plugins-official`.
  - `cli/plugins/known_marketplaces.json`: the record `zcode-plugins-official` (the retired vendor
    catalogue) is removed, because the official marketplace is bundled under its current id and a renamed
    record would point the official id at the retired vendor source.
  - A key is never renamed onto an existing sibling of the same name. `v2/provider_config.json` holds no
    pre-rename spelling and is not touched.
- Before a file changes, it is copied once to `<file>.pre-zcode-cleanup.bak` (an existing backup is never
  overwritten), then the new content is written atomically with the original file mode. Only the changed
  keys and strings (and removed records) are edited in the original text, so numbers, formatting and every
  other byte keep their exact form; a file that cannot be edited that way (for example duplicate keys) is
  left untouched and reported. A file that is not valid JSON is left untouched and reported. A symbolic
  link (file or directory) is never followed or replaced by a regular file; it is reported. Cached plugin
  directories, logs, credentials and other files are not changed.
- After a run that left nothing to retry (every skip is invalid JSON or a symbolic link), the marker
  `v2/retired-identifier-files-migrated.json` is created (exclusive create) and later starts skip the scan
  of `v2/sessions/**`. A run with a transient failure writes no marker and is retried on the next start;
  deleting the marker makes the next start scan again.
- Databases: an appended tasks-index migration `0004_retired_identifier_cleanup` rewrites the stored agent
  provider `glm` to `orvlet` (column and `meta_json`) and moves local rows whose workspace path lies in
  the old conversation workspace (`.../.zcode/workspace/...`) to the same path under `.orvlet`, keeping
  any row whose new key already exists. An active off-peak row bound to a session also stays where it is
  when another active row for that session holds, or also moves to, the new key (only one may be active
  per workspace and session), so the migration never fails on that unique index. An appended session-store migration
  `0023_retired_identifier_cleanup` moves local sessions (no workspace id) in the old conversation workspace
  the same way, with their project id, input history and workflow working directories, and moves the
  project's permissions and project-scoped local settings only when no session stays on the old project
  id; it renames `zcode` keys directly under `_meta`/`data` in stored message, part and session-entry JSON
  (unless an `orvlet` sibling exists; every such key in a row, each value moved as its own JSON text so
  booleans stay booleans and numbers keep their digits), and rewrites the stored agent name `zcode-agent` to `orvlet-agent`.
  Both run inside the existing migration runners, so they apply once per database and are recorded in the
  ledger; earlier migrations and their checksums are unchanged.
- Frozen history: applied migration ids (for example `0003_official_glm_selection` and
  `0021_official_glm_selection`) and the SQL text of applied migrations stay byte-identical because
  existing databases verify them by checksum. Their TypeScript symbols and file names are neutral.
- Out of scope: renderer local storage (a stored `zai-*` theme simply falls back to the default), the
  retired hosted-account chain below, the conversation text of old sessions, and `.orvletignore` files
  inside workspaces.

Original licenses, copyright notices, and upstream provenance remain untouched.
Residual proprietary-service modules and untranslated content are tracked separately;
this rename must not be represented as full service removal or release qualification.

## Vendor tokens: what is renamed and what stays

Two different things share the upstream vendor's vocabulary, and they are treated differently.

Renamed, because they name this application's own machinery:

- The agent provider id is `orvlet`. A stored `glm` value is rewritten once by the data migration
  above; the schemas accept only `orvlet`, and unrecognised provider values are rejected.
- The packaged agent resource directory is `resources/orvlet`, the remote asset component id is
  `orvlet` (content directory `orvlet-content`), and the binary override is
  `ORVLET_AGENT_BINARY_PATH`. The pre-rename `GLM_BINARY_PATH` override and `glm` resource
  directory are no longer searched; they described the upstream package layout, not user data, and a
  remote host whose agent component is out of date is re-deployed on its next connection.
- Theme ids are `orvlet-light` and `orvlet-dark`.
- The in-app logo is the Orvlet mark. The self-hosted server's service label is `com.orvlet.server`.
- Every drawn logo and shipped brand image derives from `packages/desktop/build/icon-source.svg` through one
  generator; see "Brand assets" below. The terminal UI banner spells ORVLET.
- The sidebar footer menu is an app menu identified by the Orvlet mark and name (test id `app-menu-trigger`).
  It holds local preferences, Settings and About; it has no avatar, sign-in or account wording.

Kept, because they identify third parties rather than this product:

- The upstream copyright line in `LICENSE` and third-party notices.
- Upstream copyright and provenance attribution in release tooling (`scripts/release-stage.mjs` records
  `derivedFrom` with the upstream copyright; `scripts/provenance-report.mjs` reports the upstream import boundary).
- Third-party Hugging Face repository ids (for example `zai-org/...`) recorded in the frozen HF2000 audit
  qualification table, which is generated from the audit corpus and lists every audited repository.
- The bundled help-docs generator's filter (`scripts/build-orvlet-help-docs.mjs`) that excludes paragraphs
  naming these vendors; it matches the names in order to drop them and never emits them.
- Model ids a user types or stores. Any model, including the upstream vendor's, is reached through a
  user-configured provider like every other; the application ships no vendor-specific provider
  family, endpoint, logo, model special case or account plan for it.

Removed rather than renamed, because they depended on a vendor account:

- The vendor business-token resolver, the platform OAuth and business base-URL environment plumbing,
  the start-plan and quota banner machinery, and the login-oriented wording that used to appear when
  a provider endpoint rejected credentials. The plugin catalogue badge no longer advertises a vendor
  subscription plan; a plugin that needs a paid plan from its own publisher still says so, without
  naming the vendor's plan.
- Session migrations that map the retired `account:*` provider ids stay: they migrate stored data
  rather than describing current behaviour, and removing them would strand existing sessions.
- The ZCode-era desktop provider importer. Before `v2/provider_config.json` existed, the desktop
  kept providers in the `provider` section of `{dataBaseDir}/.orvlet/v2/config.json`; when no
  `provider_config.json` was present, startup imported that section once. No Orvlet build writes
  `v2/config.json` (the personal provider file has been the only desktop provider store since the
  initial import), so the reader, its serialized-record schema and the importer are removed: a missing
  `provider_config.json` now starts as an empty personal configuration. `v2/config.json` is never
  deleted or rewritten by provider code; any provider entries, API keys or headers it still holds —
  including retired `account:*`, `zai-api` and `bigmodel-api` entries — stay inert on disk and can be
  re-entered in Settings. The CLI's import of its own `~/.orvlet/cli/config.json` model section is a
  separate, Orvlet-native path and is unchanged.
- Stored literals that name the retired account chain (the `account:*` provider ids in the personal
  provider file and the CLI's legacy config import, the `zai-api`/`bigmodel-api` ids in frozen
  selection migrations, the `zhipu-account` and `zhipu-coding-plan-api-key` access types, and the
  applied migration id `0003_official_glm_selection`) are still recognised when reading existing files
  and databases. A personal provider file that holds a retired account-access record is refused
  without rewriting the file. These are credential-safety
  guards for vendor-account data, not rename compatibility, so the ZCode cleanup keeps them: rewriting
  them could silently discard a stored credential.

## Whole-repository vendor identity scan (row 1728)

Product rule: no file Orvlet ships or documents names the upstream product or its vendor (ZCode, Z.ai, Zhipu,
BigModel, the `zai` id family) except (1) licence and copyright attribution, (2) the documented legacy-data
readers and frozen migrations, and (3) the conversation-import source label (`ZCode` as one import source).
This covers code, prompts, help text, docs, specs, metadata, user agents, defaults and URLs.

State ownership: `tests/vendor-identity-scan.test.mjs` owns the scan and the three allow-lists. The scan reads every
tracked text file — nothing is skipped before it is read — and files each hit under one of three scopes:

1. `product`: every hit must be named in the `ALLOW` map, with its file, category (`licence`, `legacy-reader`,
   `import-label`, `third-party-provider`) and reason.
2. `test-code`: every hit must be named in the `TEST_ALLOW` map, with the same shape and the reason it must name the
   vendor (a removal guard, a legacy-reader migration test, the import-label fixture or the opt-in provider template).
   This includes the synthetic import samples and their desktop driver, as well as the replay suite and its provider
   error controls. Keep each fixture explicit, even when the public export omits the internal desktop drivers.
3. `dated-record`: a hit is accepted only under one of the documented archive roots — `docs/parity-workstreams/`,
   `docs/archive/`, `docs/handoff/`, `docs/model-coverage/`, `docs/parity-data/`, `docs/parity*` and the generated
   ledger page — because those are dated audits that record what was removed and are never rewritten. The test prints
   how many such files there are and fails if a hit appears outside those roots.

An exemption may never cover a shipped path (`packages/*/src/`, `apps/*/src/`, `sdk/*/src/`, `config/`,
`website/src/`); a separate assertion fails if one does, so a future filter edit cannot hide a shipped leak. A stale
entry in either map also fails. Third-party Hugging Face repository ids — the remote `zai-org/<repo>` and the local
model folder name `zai-org--<repo>` — are download locations of third-party models and are not counted. The GLM
model family name is policed by `tests/orvlet-identity.test.mjs`. The repository and shipped-source scans
pin reviewed compatibility, historical, and model comparator lines to digests of their source text.
Additional matching lines in those files require review. This preserves exact model identifiers and
pre-rename artifact references while keeping them out of Orvlet identity surfaces.

### Exception: opt-in third-party API provider templates (row v829)

The vendor's public inference APIs are ordinary third-party providers, like any other cloud provider. The bundled
provider catalog (`config/provider/orvlet-builtin.json`) lists two standard templates, `zai` (global endpoint) and
`bigmodel` (China endpoint), each an `api-key` template with an OpenAI-compatible chat-completions base URL, no
bundled model list (the user adds the model ids their key can use) and no default model. They are off by default:
`providerRules` stays empty, nothing is connected, no key is stored and no request is made until the user adds the
provider in Settings with their own key. The retired hosted-account access types (`zhipu-account` and the coding-plan
login types) stay removed; `tests/standalone.test.ts` still asserts that. The allow-list category for this file is
`third-party-provider`; names outside this template file require a documented compatibility or model attribution reason.

Acceptance: `pnpm test:vendor-removal` fails when a shipped or documented file outside `ALLOW` matches, when
test code names the vendor outside `TEST_ALLOW`, when a hit lands outside the documented archive roots, when an
exception covers a shipped path, or when either map names a file that no longer matches (stale entries fail).

## Brand assets

`packages/desktop/build/icon-source.svg` is the single source of truth for the logo. It holds one full-canvas
`<rect id="orvlet-tile">` (the app-icon tile color and corner radius) and one `<g id="orvlet-mark">` of
self-closing shapes painted in a single color. `packages/desktop/build/icon-source-small.svg` is an optional
pixel-grid rendition with the same structure, used for outputs of 32 px or less; it records the SHA-256 of the
`icon-source.svg` it was drawn for in `data-drawn-for-sha256`, and the generator refuses a mismatch, so it must be
redrawn or deleted whenever the main source changes.

Regenerate everything with:

```sh
pnpm --filter @orvlet/desktop brand:generate          # writes all outputs (macOS: uses iconutil for ICNS)
pnpm --filter @orvlet/desktop brand:generate --check  # fails when a generated text artifact is stale
```

`packages/desktop/scripts/brand-assets.mjs` (pure) parses the sources and renders the text outputs;
`packages/desktop/scripts/generate-brand-assets.mjs` writes them and rasterizes images in headless Chromium through
the desktop package's `playwright-core` dependency. Outputs:

- Full-bleed tile (favicons and web): `build/icons/{16..1024}x*.png`, `public/logo/icons/*`,
  `packages/web/public/favicon.ico` and the inline 32 px favicon in `packages/web/index.html`. The retired
  Windows/Linux desktop icons (`build/icon_windows.png`, `build/icon.ico`, `build/icon_installer.ico`) are no
  longer generated or shipped.
- Apple icon grid (824 px tile on a 1024 px canvas with a drop shadow): `build/icon.icns`,
  `build/icon_installer.icns`, `build/icon.png` (runtime dock icon in development and packaged builds, and the About
  window icon), `build/icon_installer.png`, `public/icon_512@2x.png`.
- macOS menu-bar template image: `build/trayTemplate.png` and `@2x`, the bare mark in black on transparency cropped to
  its bounds. It is available for a macOS status item.
- DMG background: `build/dmg_background_base{,@2x}.png` (logo-free art) with the app icon and product lockup
  composited on top into `build/dmg_background{,@2x}.png`.
- Inline app icons in the pre-bundle startup shells (`packages/desktop/src/renderer/index.html`,
  `packages/web/index.html`) and the About window (`packages/desktop/src/main/aboutWindow.ts`), between
  `orvlet-app-icon:begin/end` markers.
- `packages/ui/src/components/ui/orvletMarkGeometry.generated.ts`, from which `OrvletLogo` (the mark in
  `currentColor`) and `OrvletAppIcon` (tile plus mark) render. The React startup screen, onboarding welcome and
  new-conversation empty state show `OrvletAppIcon`, the same tile as the dock icon; the sidebar app menu and agent icon
  show `OrvletLogo`. `packages/ui/src/assets/brand/logo-orvlet.svg` is the collapsed-sidebar copy.

Replacing the logo is: replace `icon-source.svg` (keeping the structure), redraw or delete
`icon-source-small.svg`, run the generator, and run `tests/orvlet-identity.test.mjs`, which fails on stale generated
text, a stale small source, or any surface that still draws the retired upstream "Z" letterform.

## Acceptance

- Root package, desktop package/product name, CLI package/bin, and release executable
  names identify Orvlet.
- Desktop UI and both existing message catalogs use Orvlet as the product name.
- No code path reads a `.zcode` data root, a `ZCode*` profile, a `ZCODE_*` variable, a `zcode://` link, a
  `zcode` stored key, a `zai-*` theme id, the `glm` agent provider id or the `zcode-plugins-official`
  marketplace id, except the one-time data migration, frozen migration history and the conversation-import
  reader described in "Exception: importing conversations from an installed ZCode".
- The one-time data migration is covered by fixtures holding every legacy value, an idempotency check,
  a backup check and an unrelated-data check.
- `orvlet --help` identifies Orvlet and has no vendor-login instructions.
- `tests/orvlet-identity.test.mjs` fails if the upstream name (ZCode, Z.ai, Zhipu, GLM, BigModel) appears in the
  UI or CLI message catalogs, native menus/About/tray, installer product strings, HTML titles or the TUI banner,
  or in any shipped source file outside an explicit allowlist (the one-time data migration, frozen migration
  history, the retired hosted-account guards, the conversation-import exception above, and the "Kept" third-party
  references: upstream copyright and provenance attribution in release/provenance tooling, third-party Hugging Face
  repository ids in the frozen HF2000 audit table, and the help-docs generator's exclusion filter for these names).
- Existing standalone regressions, workspace typecheck, lint, architecture checks,
  desktop bundles, and CLI build are executed and reported independently.
- Repository-destination changes and unrun native/offline tests are reported explicitly.
