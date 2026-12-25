# Plugin sources and suggested sources

## Goal

Users can add well-known, legitimately licensed plugin, skill and MCP sources with one explicit
action, without Orvlet operating or contacting a catalog on their behalf.

## Suggested sources

- Orvlet ships a small static list of suggested sources in `packages/shared/src/plugin-suggested-sources.ts`.
  The list is data in the application bundle. It is never fetched, refreshed or updated remotely, and
  showing it makes no network request.
- Each entry states its publisher, what it contains (plugins, skills, MCP servers), its license, its
  format, and an `https://` link to the repository or registry. An entry is only listed after its
  repository was verified to exist, be maintained, have a clear license and work with the Orvlet
  code path it uses. Publishers are named as authors, not as endorsers of Orvlet.
- Apart from the default set (see "Default marketplaces" below), nothing from the list is added
  automatically. A suggested source becomes a personal source only when the user presses **Add** on
  it. That click is the explicit network operation; it is the same operation as typing the source
  into **Add marketplace** and follows the same validation, staging and error reporting.
- A suggested source that is already registered shows **Added** instead of **Add**. Matching uses the
  registered source (GitHub repository), not the marketplace name alone, so an unrelated source that
  happens to use the same name is not reported as added.
- The list carries the note that third-party content is not reviewed by Orvlet. Adding a source grants
  nothing: plugin details (skills, commands, agents, hooks, MCP servers) are shown before install, an
  installed plugin's tools run under the user's permission settings, and MCP servers need their own
  configuration.
- No telemetry, ranking, install counts or automatic updates are attached to suggested sources.

## Default marketplaces

Owner decision, 2026-11-09 ("add all of the marketplaces that are safe as a default so they have
something to work with"). This overrides the old "nothing is added automatically" rule for exactly
the entries marked `default: true` in `plugin-suggested-sources.ts`, and nothing else.

- **Default set.** The organization-published entries that were verified: Anthropic
  (`claude-plugins-official`, `knowledge-work-plugins`, `anthropic-agent-skills`), Hugging Face
  (`huggingface-skills`), Microsoft (`skills`), Cloudflare (`cloudflare`), Supabase
  (`supabase-agent-skills`) and Trail of Bits (`trailofbits`), plus the MCP Registry. Community
  entries (`superpowers-marketplace`, `claude-code-workflows`) stay one-click suggestions. The
  eight plugin marketplaces were re-checked on 2026-11-09 against GitHub: each repository exists,
  is not archived, was pushed to within the last 40 days, publishes `.claude-plugin/marketplace.json`
  whose `name` equals the entry id, and carries the license listed in the entry (Apache-2.0, MIT,
  CC-BY-SA-4.0). `anthropics/skills` has no repository-level license file: each skill folder carries
  its own `LICENSE.txt` (Apache-2.0 in 18 of 19 folders; `doc-coauthoring` has none), which the
  entry states as "Per skill". No entry was dropped. A default that later fails this check is
  removed from the data, not hidden.
- **The MCP Registry** is not a plugin marketplace, so there is nothing to register: it is already
  the built-in MCP search source and is contacted only when the user searches (`MCP Registry`
  below). `default: true` records that it is part of the default set; it adds no record, no startup
  request and no catalog fetch.
- **Registration makes no request.** On a profile that has never run the migration, the default
  plugin marketplaces are written to `known_marketplaces.json` as records
  `{ id, source: { source: "github", repo }, name, isDefault: true, pluginCount: 0 }` with no
  catalog. The UI labels them **Default**. Registering reads no repository, starts no Git or HTTP
  operation and appends nothing to the connection log.
- **Versioned migration.** `known_marketplaces.json` carries `defaults: { "migrated": 1, "removed":
  [] }`. A missing or lower `migrated` runs the registration once (fresh and existing profiles
  alike) and then stores the new version, so a profile never registers defaults twice. A default the
  user already added themselves (matched by GitHub repository, the same rule as the **Added**
  badge) is left exactly as it is: not relabelled, not refetched. Later versions of the list can
  bump the version to offer only new entries.
- **Removals are remembered.** Removing a default (or an equivalent source the user added) in the
  sources dialog adds its id to `defaults.removed`; no later start, migration or refresh re-adds it.
  Only **Restore default marketplaces** does.
- **Restore default marketplaces** is an action in the Plugin Marketplace sources dialog and in the
  command palette. It clears `removed`, registers every default that is missing and reports how many
  it restored (zero when none was missing). Like registration it makes no request.
- **Network.** Nothing is fetched at startup or in the background. A default whose catalog is not
  loaded (never fetched: no `lastUpdated`) is fetched one source at a time when the user opens the
  Plugin Marketplace, and every registered source is refreshed when the user presses **Refresh**.
  The fetch is the ordinary add-source operation (`updateMarketplace` -> `addMarketplace`: https only,
  staging, path containment, content review), with no shortcut. It is visible: each default shows
  its status (not loaded, fetching, ready with the plugin count, failed with the reason) in the
  marketplace and in the sources dialog, and each fetch appends a connection-log entry (host
  `github.com`, port 443, the repository in `marketplace`, decision `allowed`) to
  `network-audit.jsonl` even when **Record every outbound connection** is off. While **Work
  offline** is on nothing is fetched: opening the marketplace starts no fetch, **Refresh** skips the
  default sources (a request that names one source is refused by the offline guard, as for any
  source), the marketplace says
  "Catalogs are not loaded while Work offline is on", the sources keep their **Not loaded** status
  and nothing is recorded as an attempt. Turning Work offline off later does not fetch by itself;
  the next opening of the marketplace or **Refresh** does. A failed fetch is shown once and is not
  retried until the user opens the marketplace again or presses **Refresh**.
- **Nothing installs automatically.** A default only supplies a catalog to browse. Plugin details
  (skills, commands, agents, hooks, MCP servers) are shown before install, installs and the tools of
  an installed plugin run under the user's permission settings, and the "not reviewed by Orvlet"
  note stays.
- Verification: `apps/orvlet-cli/packages/adapters/test/default-marketplaces.test.ts` (migration
  runs once, removals are remembered, restore works, registration fetches nothing, an existing
  user source is untouched),
  `apps/orvlet-cli/packages/bootstrap/test/default-marketplaces-offline.test.ts` (the load step
  skips every fetch under Work offline and records one log entry per fetch otherwise),
  `packages/ui/test/defaultMarketplaceStatus.test.ts`, and the real app fixture
  `tests/fixtures/default-marketplaces-real-app.mjs`.

## Claude Code marketplace compatibility

Sources in the Claude Code format (`.claude-plugin/marketplace.json` at the marketplace root, plugins
with an optional `.claude-plugin/plugin.json`) are read as follows. The mapping is read-only: Orvlet
loads only what the manifest or entry declares and adds no behavior.

- A relative plugin source that starts with `./`, or is `.`, resolves from the marketplace root (the
  directory containing `.claude-plugin/`). `metadata.pluginRoot` applies only to bare names (a single
  directory name without `/`). For compatibility with existing catalogs, a path not found there is
  still looked up under `pluginRoot`.
- Plugin paths never leave their marketplace. A string plugin source, a bare entry name, a
  `metadata.pluginRoot`, and the `path` of a `directory`, `git`, `github` or `git-subdir` source
  resolve only inside the materialized directory of the source they came from: the marketplace root
  (Orvlet's private copy of a Git, GitHub or zip marketplace, the manifest-only directory of a URL or
  settings marketplace, or the root of a user-added local directory or file marketplace), or the
  fetched plugin repository for a subdirectory. Absolute paths (including `~` and Windows drive or
  UNC paths) are rejected, `..` segments that climb out are rejected, and the resolved path is
  checked again after `realpath`, so a symbolic link inside the fetched content that points outside
  is rejected too. A path that is not found inside the marketplace is reported as missing; it is
  never looked up relative to the current working directory or as an absolute path. A rejected path
  produces the error `Plugin path escapes its marketplace: <path>` for that plugin, and nothing is
  copied, installed or loaded from it. Local marketplaces follow the same rule relative to their own
  root; the only difference is that their root is a directory the user chose.
- **Git sources.** Before `git clone` runs, the URL must be `https://`, `ssh://` or scp-style
  `user@host:path` (user and host start with a letter or digit). A local path or `file://` URL is
  accepted only for a marketplace the user added themselves, never for a plugin source named in a
  marketplace manifest. `http://`, `ext::`, `fd::` and other transports, and anything that starts
  with `-`, are refused with `Git source URL is not allowed` and Git is not started. The clone
  arguments end options with `--` before the URL, the branch is passed as `--branch=<ref>`, and a
  commit pin for `git checkout` must be hexadecimal.
- Inside an installed plugin, component paths (`skills`, `commands`, `agents`, `hooks`,
  `mcpServers`, command `source` files, the default `.mcp.json` and `hooks/hooks.json`) resolve only
  inside the plugin root, with the same absolute, `..` and `realpath` checks; an escaping path is
  reported as `plugin_component_path_invalid` and skipped. A symbolic link to a command file is
  followed only when its target stays inside the plugin root. `${CLAUDE_PLUGIN_ROOT}` and
  `${ORVLET_PLUGIN_ROOT}` expand to that contained root; they grant no access outside it by
  themselves, and hook and MCP commands keep running under the user's tool permissions.
- When Orvlet copies a marketplace or plugin directory into its private storage, symbolic links are
  copied verbatim, so a relative link inside the copied directory keeps resolving inside the copy.
  An absolute link whose target is inside the copied directory is rewritten to the equivalent
  relative link. A link whose target is outside the copied directory (for a plugin: outside the
  plugin, even if still inside its marketplace) or that dangles is not copied. Installing a plugin
  reports each link it did not copy as a `plugin_component_path_invalid` warning; a component or
  plugin source that relied on such a link is then reported as missing.
- The desktop's read-only listings of plugin skills and commands apply the same containment: a
  declared or default `skills`/`commands` directory, each listed `SKILL.md` or command file, and a
  skill's `_meta.json` are read only when they resolve inside the plugin root after `realpath`.
  Symbolic links that stay inside the plugin are followed; links that leave it or dangle are skipped.
- When the fetched plugin has no `plugin.json`, the marketplace entry is the manifest, whatever the
  value of `strict`. Orvlet writes that entry-derived manifest into its private plugin cache at
  install time. Zip sources still require a manifest in the extracted root unless `strict` is
  `false`, so a wrong archive root is not installed silently.
- A `skills` field in a manifest adds to the default `skills/` directory. The exception: when an entry
  whose source is the marketplace root itself (`.` or `./`) lists `skills`, only those directories
  load and the default `skills/` directory is not scanned. Orvlet records this in the synthesized
  cache manifest as `"defaultSkillsDirectory": false`, a field Orvlet owns; the plugin loader and the
  plugin detail view honor it.
- Unsupported components keep their existing diagnostics; they are never emulated.

## npm package sources

A personal marketplace can come from an npm package, so bundles published on npm (Pi-style packages
of skills, commands, agents, hooks, MCP servers, extensions and themes in the plugin layout) install
through the same review as Git sources. No code was copied from Pi.

- The user types `npm:<spec>` in **Add marketplace** (or `orvlet plugins marketplace add
  npm:<spec>`). `<spec>` is either a registry package name with an optional version, range or tag
  (`npm:orvlet-plugin-foo`, `npm:@scope/pkg@^1.2.0`; at most 214 characters, no spaces, not starting
  with `-`) or the absolute path of a local `.tgz` package file. Git, URL, `file:`, `github:` and
  alias specs are refused ("Only registry packages and local .tgz files are supported for npm
  sources.") — Git sources have their own path above.
- While the input starts with `npm:`, the dialog shows the exact command that will run before the
  user presses **Add**: `npm pack <spec> --ignore-scripts --json --pack-destination <temporary
  folder>`, and says that it downloads the package from the npm registry configured for npm on this
  Mac and runs no package scripts. Nothing runs until **Add** (and **Update** for a refresh, which is
  the same explicit operation).
- The package is fetched with the user's `npm` from `PATH` (`npm is not installed on this computer`
  otherwise), with `npm_config_ignore_scripts=true` in its environment as well as the flag, a 90 s
  limit, `--` before the spec, and no other arguments. A package file over 64 MiB, or one that
  decompresses to more than 256 MiB (measured by streaming it before anything is written), is
  refused. The tarball is unpacked with the system `tar`
  into a private temporary folder; its `package/` folder is the source root. Everything after that is
  the Git path: a `.claude-plugin/marketplace.json` makes it a marketplace; a package that is one
  plugin (`.claude-plugin/plugin.json` at its root) becomes a one-plugin marketplace named after
  the package (lowercased, `@` and `/` replaced by `-`) whose entry is `./`. Staging, containment of
  paths and links, and the install review are unchanged. The temporary folder is removed afterwards.
- The known-marketplaces record stores `{ "source": "npm", "package": "<spec>" }`.
- Plugins bundle extensions (`extensions/`, `specs/extensions.md`) and color themes (`themes/*.json`,
  below) like any other plugin, so a package can carry both.

## Cross-editor add-ons

Add-ons from other editors (VS Code, Cursor, JetBrains IDEs, Nova) are never run as foreign
extensions. Declarative pieces may be translated into Orvlet formats and the rest is reported:
VS Code/Cursor color themes import into the user theme format, VS Code/Cursor snippet files and
keybindings translate into clips and shortcut bindings, and VS Code, JetBrains and Nova package
manifests can be inspected as metadata (`specs/cross-editor-compatibility.md`). This adds no source
kind and no network operation to the marketplace.

## Plugin color themes

- An enabled plugin may ship color themes as `themes/<name>.json` files in the user theme format of
  `specs/themes.md` (at most 16 files, each at most 64 KiB; the folder and each file must resolve
  inside the plugin root). They are validated with the same runtime schema (`parseUserThemeFile`); an
  invalid file is listed with its error and cannot be applied.
- Settings → Appearance → **Color theme** lists them under **From plugins** with the plugin's name.
  Choosing one fills the custom theme editor and the preview; **Apply** stores it as the custom theme
  exactly like a loaded theme file. A theme is only data (validated colors), so it grants nothing.

## MCP Registry

- The official MCP Registry (`https://registry.modelcontextprotocol.io`) is a suggested MCP source.
  Searching it is an explicit user action from MCP settings; nothing is fetched until the user
  searches, and results are not cached or refreshed in the background.
- A registry `server.json` maps to a user-configured MCP server draft: a remote (`streamable-http` or
  `sse`) becomes a URL server with its declared headers; an `npm`, `pypi` or `oci` package with
  `stdio` transport becomes `npx -y`, `uvx` or `docker run -i --rm` with the declared runtime and
  package arguments and a pinned version. Declared environment variables and headers are filled with
  their defaults or left as named placeholders for the user; secrets are never invented.
- The draft opens in the existing MCP server form. Nothing is saved or started until the user reviews
  the command or URL and presses **Save**. Packages with unsupported registry types or transports are
  shown as not installable rather than approximated.
- User-owned saved MCP connection presets (imported from a file the user chooses, with provenance and
  sign-in consent) are specified in `mcp-presets.md`. Orvlet ships no preset catalog.

## Bundled plugins

Task-relevant recommendations from already registered personal sources are specified separately in
`plugin-recommendations.md`. Suggested source repositories do not enter that ranking until the user
has added them and their cached inventory is available.

- The bundled catalog (`orvlet-plugins-official`) contains exactly the plugins whose packages ship in
  this repository and are defined in `apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts`:
  **Browser Use** (`browser-use`), **Orvlet Guide** (`orvlet-guide`, including the `/workflow`
  command, `dynamic-workflows` and the first-party `skill-creator` skill), and the internal `node-repl-host` runtime
  (never listed). All three are default-enabled.
- A definition exists only when its package exists. Upstream catalog entries without a package in
  this repository (`documents`, `pdf`, `presentations`, `spreadsheets`, `skill-creator`,
  `plugin-creator`, `restore-legacy-sessions`) are not defined, not listed and not default-enabled.
  iOS Simulator and Android Emulator support is built in as the `IosSimulator` and
  `AndroidEmulator` tools (`specs/device-tools.md`), not as plugins, so `ios-simulator` and
  `android-emulator` stay undefined.
- A user or workspace configuration that still names one of those retired ids retains the entry.
  It has no effect on enablement or diagnostics. The Plugins **Add** menu omits the retired plugin
  creator. On a fresh installation, Skills **New skill** uses the skill supplied by Orvlet Guide.

- **Settings → Skills → New skill** opens an editable draft for the selected workspace and Skills
  scope. On click it reads the same workspace skill catalog as a new composer, applies its enabled
  skill selection and includes the discovered file path in the mention. If the creator is
  unavailable, disabled or suppressed, the draft contains a plain authoring request. Opening the
  draft leaves sending and file writes to the user and the task's existing approval flow.
- Skills Settings waits for the selected workspace's local plugin inventory before reading
  installed skills. When several versions of an official plugin remain in the cache, discovery
  uses the version selected by the bundled catalog. Exercise creation in both scopes. In a
  disposable profile, verify the selected scope key, absence in the other scope after loading,
  and rediscovery after switching back before opening the skill in a fresh task.
- The creator guides the agent in writing or updating a named `SKILL.md`, preserving the
  selected project or personal destination and existing user content. It describes how to verify
  the resulting skill using local discovery. **Turn into skill** on a completed task uses the
  separate reviewed suggestion and **Save skill** flow in `skill-suggestions.md`.
- The native Mac app with a bundled runtime includes Orvlet Guide beside the packaged agent
  so a fresh profile can discover the creator without a network connection.
- Every packaging list that stages official plugins (desktop agent bundle, single-executable CLI,
  remote prebuilds) stages every defined plugin; a test compares each definition with its package
  manifest and required seed files.

## Acceptance

1. Rendering settings with suggested sources makes no network request and adds no source (the
   default marketplaces are registered by the migration, not by rendering).
2. Every suggested source uses an `https://` link, has a license, publisher and contents, and a unique
   id and source.
3. Pressing **Add** calls the same add-source operation with that entry's source string.
4. Each listed source was added, browsed, and had one plugin installed, loaded and removed through the
   real adapter code path before being listed.
5. A registry server maps to a draft only from declared fields; unsupported shapes are rejected.
6. For both remote and local marketplaces, a plugin source that is absolute, climbs out with `..`,
   reaches outside through a symbolic link, or exists only relative to the working directory is
   rejected with `Plugin path escapes its marketplace` (or reported missing) and never installed;
   `./path`, nested relative paths and bare names under `metadata.pluginRoot` keep installing.
7. A plugin source whose Git URL is an option (`--upload-pack=…`) or another transport (`ext::`)
   is refused before Git starts; clone arguments put `--` before the URL
   (`tests/standalone-plugin-sources.test.ts`).
9. `npm:<spec>` parses to an npm source; Git, URL and option-like specs are refused before npm runs;
   a local `.tgz` of a one-plugin package and of a marketplace package installs through the real
   adapter with `npm pack --ignore-scripts` (a package `prepack` script never runs)
   (`apps/orvlet-cli/packages/adapters/test/npm-plugin-source.test.ts`, no network).
10. Plugin themes are listed, validated and contained.
11. The default marketplaces are registered once without a request, removals stay removed, restore
    re-adds the missing ones, their catalogs are fetched only on opening the marketplace or Refresh,
    and never under Work offline (see "Default marketplaces").
8. Every official plugin definition resolves to a package whose manifest name and version match and
   whose required seed files exist; a configuration enabling a retired id resolves with no
   diagnostics and no extra plugin.

## Protected plugin records

The installed-plugin record `<cli storage>/plugins/installed_plugins.json`, the marketplace list
`<cli storage>/plugins/known_marketplaces.json`, and the folders `<cli storage>/plugins/marketplaces/`
and `<cli storage>/plugins/cache/` decide which plugin code runs. They are trusted configuration like
`lsp.json`: agent file tools may read but never write them, and commands under the private-state
guard cannot write them (`specs/tool-approvals.md`, "Write-protected settings";
`specs/command-sandbox.md`). Orvlet's plugin manager writes them from its own process.

## Source helper ownership

The existing atomic directory module retains process reservations, live transaction ownership,
recovery, authority commit observation, finalize and rollback. Its contained-copy helper performs
the same copy, link rewrite and repeated containment checks, without owning a transaction.
ZIP source lifecycle, extraction limits, redirects, abort handling and cleanup remain with the
existing source module; an adjacent validation module carries its unchanged entry, path, header
and URL predicates. Existing public exports and all source security refusals remain intact.

## Discovery helper ownership

The plugin adapter retains its original discovery state, duplicate handling, managed enable policy,
priority order and public exports. Adjacent modules hold the same manifest and metadata loaders,
component-root resolution, hook parsing, generated-command metadata and read-only preview.
They do not add another discovery owner or change filesystem containment, source admission,
activation, hook approval, MCP configuration, cancellation or installed-record precedence.

## Marketplace module ownership

The marketplace public module preserves its existing function and type exports. Adjacent modules
carry the original source fields, parsing, records, dependency closure, Git/HTTP loading, catalog
operations, installation, validation, preview and immutable evaluation bodies. They do not import
the public barrel or introduce another operation owner.

Atomic activation, rollback, record persistence and source authority still occur in the same
original operation sequence. Hardened Git arguments, pin validation, retries, egress admission,
ZIP/npm guards, file containment, cleanup and comparison limits are unchanged. Read-only preview
and comparison remain distinct from source loading or installation. No new network request,
plugin execution, record migration or security exception is introduced.

## Zip archive sources (row 1889)

A marketplace entry's `source` may be `{ "source": "url", "type": "zip", "url": "https://…",
"sha256": "<64 hex>" }`. The URL must be HTTPS (plain HTTP only for loopback addresses in tests). The
`sha256` pin is **optional**: when present the downloaded archive's SHA-256 must match it before a
single entry is extracted (`Plugin zip sha256 mismatch: expected=…, actual=…`, nothing extracted,
the staging folder removed); a malformed pin is refused. Without a pin the archive is still bounded
(size, entries, symlinks, path escapes) and the review shows "not pinned to a hash". Verification:
`apps/orvlet-cli/packages/adapters/test/plugin-zip-source-optional-pin.test.ts`.

## Plugin dependencies (row 1884)

A marketplace entry's `dependencies` install with the plugin (existing closure). A dependency that
was not installed before is recorded with `autoInstalled: true`; installing it explicitly later clears
the flag. Disabling a plugin that an **enabled** plugin lists as a dependency is refused: `<id> cannot
be disabled: the enabled plugin <dependent> needs it. Disable that plugin first.` (CLI, desktop and
protocol all go through `setOrvletPluginEnabled`). `orvlet plugins prune [--dry-run]` removes
auto-installed dependencies that no installed plugin needs any more (and their cache; plugin data is
kept). Verification: `apps/orvlet-cli/packages/bootstrap/test/plugin-dependencies-row1884.test.ts`.

## Dependency consent (row 2429)

`orvlet plugins install` (and update) asks a separate dependency question only when the reviewed
closure contains plugins other than the target: it lists the exact dependency plugin ids and requires
a `y` before the content-review acknowledgement. A plugin that declares no dependencies skips that
step (no dependency text, one prompt). Declining either prompt installs nothing. Verification:
`apps/orvlet-cli/packages/cli/test/plugins-dependency-consent-row2429.test.ts`.
