# Project configuration trust

## Problem

The agent runtime (the CLI, and the agent the desktop Host starts for each workspace) merges
`orvlet.json` and `.orvlet/config.json` from the repository root down to the working folder, plus an
explicit project configuration path (`projectConfigPath`), into its runtime configuration (`createConfig`,
`apps/orvlet-cli/packages/adapters/src/config/config-factory.ts`). These files are part of the
repository, so anyone who can put a file into a repository the user opens could write them. Before
this change a cloned repository could, with no prompt:

- route provider requests (which carry API keys) through its own proxy and make them trust its own
  CA (`network.httpProxy`, `network.caCertFile`), and give the same values to every Bash child
  (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO`);
- move Orvlet's storage (sessions, plugin cache, MCP sign-ins, model I/O records) into the
  repository (`storage.dir`, `storage.sessionDbPath`);
- start the task in Full access (`permission.mode: "yolo"`) when no CLI flag or saved mode exists,
  pre-approve tools (`permission.allowedTools`) and auto-approve high-risk requests;
- load plugin code from folders it names (`plugins.dirs`, enabled by default) and add plugin
  marketplaces (`plugins.extraKnownMarketplaces`).

Separately, the folder-trust gate (`isFolderTrustedForAutomation`, `@orvlet/shared/folder-trust`)
treated a trust file without the `migrated` flag as "no gate". Only the desktop sets that flag, so on
a CLI-only install every folder counted as trusted for project hooks, project MCP servers, project
always-instructions and agent customizations.

## Rules

Project configuration may describe the project and may **narrow** what the agent does. It never
widens permissions, network egress, certificate trust or storage. Each key of the configuration file
schema (`OrvletConfigFileSchema`, `apps/orvlet-cli/packages/adapters/src/config/schema.ts`) has one
of three classes:

| Class | Keys | From a project file |
| --- | --- | --- |
| **User only** | `network.*` (`httpProxy`, `noProxy`, `caCertFile`, `timeout`); `storage.*` (`dir`, `sessionDbPath`); `permission.allowedTools`; `permission.autoApproveHighRisk: true`; `permission.allowMediumRiskInAuto: true`; `permission.mode` when it is more permissive than the mode already in effect; `plugins.dirs`; `plugins.extraKnownMarketplaces` | Always ignored, in trusted folders too. These belong in `~/.orvlet/cli/config.json`, the environment (`ORVLET_*`), CLI flags, or the administrator's managed requirements. |
| **Folder trust** | `plugins.enabled: true`; `plugins.enabledPlugins` entries set to `true`; `plugins.options`; `features.*: true`; `memory.use: true` | Used only when the folder is explicitly trusted (`specs/tool-approvals.md`, "Folder trust"). Otherwise ignored. |
| **Project** | `permission.disallowedTools`; `permission.autoApproveHighRisk: false`; `permission.allowMediumRiskInAuto: false`; `permission.mode` equal to or narrower than the mode in effect; `plugins.enabled: false`; `plugins.enabledPlugins` entries set to `false`; `plugins.suppressedBuiltins`; `features.*: false`; `memory.use: false`; `modelStream`, `skills`, `skill`, `command`, `logging`, `history`, `ui`, `toolConcurrency`, `modelAnomalyGuard` | Used as before. |

### Merging

A project layer never replaces a section. `config-merger.ts` deep-merges every section of a project
file onto the lower layers (`mergeProjectLayer`), so leaving a key out or writing an empty object
removes nothing. Lists a project can only add to are unions with the lower layers:
`permission.disallowedTools`, `plugins.suppressedBuiltins`, `plugins.dirs` (user-only anyway) and
`skills.roots` (the project's roots are added to the user's). `skill` and `command` overrides merge
per key; an untrusted project may only set `enable: false` (`true` needs folder trust), and
`skills.enabled: true` needs folder trust too. MCP servers merge per name and a lower (user) server
is never altered by a project entry of the same name. Prototype keys (`__proto__`, `constructor`,
`prototype`) are skipped. `adapters/test/project-config-trust.test.ts` checks every top-level section
of the schema: a project cannot remove or loosen a user value unless the section is listed as
project-changeable (`modelStream`, `ui`, `toolConcurrency`, `modelAnomalyGuard`), and a new schema
section fails that test until it is classified.

Further narrowing-only keys (a value that widens is ignored like a user-only key):

- `permission` from a project layer merges key by key with the lower layers (it never replaces the
  user's object), and `permission.disallowedTools` is the **union** with the lower layers' list: a
  project can add denied tools but never remove one, and an empty list or a lone `mode` erases
  nothing.
- `history.persistence`: a project may set `none`; `save-all` is ignored when the layer below chose
  `none`. `logging.level`: a project may only raise the level (`debug` < `info` < `warn` <
  `error`), never ask for more logging than the layer below. Other `logging` and `history` keys of a
  project layer merge key by key.
- `skills.roots`: each root is resolved against the project file's folder and kept only when it stays
  inside it; an absolute path outside the project or a `..` escape is ignored (named in the warning).
- `subagents` (`specs/subagent-delegation-controls.md`): a project may only narrow. Each runaway cap
  (`maxDepth`, `maxConcurrent`, `maxSpawns`, `maxWebSearches`) is kept only when it is no larger than
  the layer below (the user's value, else the spec default); `delegation` may only move toward `off`
  (`off` < `on_request` < `proactive`); `effort` needs folder trust. A value that widens is ignored
  like a user-only key.

Keys with their own existing gates keep them and are not changed here: project `hooks` are withheld
from the executable configuration and need folder trust plus a per-declaration review
(`specs/hooks.md`); project `mcp.servers` (and the workspace's `.agents/mcp.json`) start only in a
trusted folder and after the user approved that exact launch (`specs/tool-approvals.md`, "Project MCP
servers"). The command sandbox, shell environment policy and permission profiles are user-level files
only (`specs/command-sandbox.md`); the configuration file has no `env`, `shell` or `sandbox` key, and
unknown keys are discarded by the schema.

- **Mode order.** `plan` < `build` (Ask before changes) < `edit` < `auto` < `yolo` (Full access). The
  mode in effect before the project files is the user file's `permission.mode`, else the default
  (`build`). Project files are applied from the repository root down; each accepted mode becomes the
  new limit, so a deeper file cannot widen what an outer project file narrowed. A layer's
  `permission` object replaces the lower one when merged (an absent mode falls back to the
  default), so a project `permission` object without a mode carries the limit as its mode when the
  limit is narrower than the default; otherwise a user `plan` would widen to `build`. Environment and CLI
  layers still apply after the project layer, and a saved task mode or an explicit `--mode` still
  wins (`runtime-config.ts`). Managed requirements still clamp the result.
- **Folder key.** The workspace key `workspaceIdentity?.trim() || workspacePath` of the working
  folder, and for a local folder also its real path (what `orvlet trust` records). An explicit
  `untrusted` for either spelling wins.
- **Which files.** Every project-scope file: discovered `orvlet.json` / `.orvlet/config.json` and an
  explicit `projectConfigPath`. `--restricted` still skips project files entirely.
- **Warning.** When anything is ignored, the agent records one warning diagnostic
  (`config_project_keys_ignored`, severity `warning`) that names the ignored keys (key paths only,
  never values) and whether each needs user configuration or folder trust. It is written to the
  agent log ("Project configuration keys ignored") and shown by `/debug-config`. The rest of the file
  still applies.
- **Storage lookups.** `resolveWorkspaceStorageDir` no longer reads project files: the storage folder
  comes from the user file, `ORVLET_STORAGE_DIR` or the default.

## Project root markers

Project files are found from the working folder up to the **project root**: the nearest folder
(the working folder included) that contains one of the root markers. The default marker is `.git`
(a folder or a file, so worktrees count); without any marker folder only the working folder is
read. Files are applied from the root down, so a deeper file wins for its folder.

- **Where it is set.** `projectRootMarkers` (an array of 1 to 8 plain file or folder names) in the
  user file `~/.orvlet/cli/config.json` only. A repository must not choose where its own root ends,
  so the key is never read from a project file, and an invalid user value (separators, `.`, `..`,
  control characters, an empty or oversized list) is ignored with a warning diagnostic and the
  default `.git` applies. Marker names are matched inside each folder, never as paths, so a marker
  cannot point outside the walk.
- **Provenance and trust.** Every discovered file, whatever marker found it, passes the same
  project policy as above: user-only keys are refused, trust-gated keys need folder trust, and
  permission modes only narrow. Configuring a marker widens only which parent folders are read; it
  grants no permission. `/debug-config` shows each file's layer and the one `config_project_keys_ignored`
  warning unchanged.
- **Acceptance.** With `projectRootMarkers: ["pnpm-workspace.yaml"]` in the user file and no `.git`
  below the marker folder, a config in the marker folder is merged under the nested one; an unsafe
  key in either is refused with the warning; a project file that sets `projectRootMarkers` has no
  effect.
- **Executed (row 1770, 2026-11-02).** `tests/fixtures/debug-config-real-cli.row1770.py`
  runs the built CLI in a real pty from `repo/src/deep` with a user file (`logging.level=debug`,
  `permission.mode=build`), a root project file (`logging.level=info`, `permission.mode=plan`) and a
  nested `src/.orvlet/config.json` (`logging.level=warn`). `/debug-config logging.level` prints
  `logging.level = warn [set; assigned]  Project config (…/repo/src/.orvlet/config.json)` and
  `/debug-config permission` prints `permission.mode = plan [set; assigned]  Project config
  (…/repo/.orvlet/config.json)`; the file list shows the user file and both project files loaded. A
  second session removes `.git`, adds `projectRootMarkers: ["pnpm-workspace.yaml"]` to the user file
  and a `pnpm-workspace.yaml` at the root: the same two layers are found and the same value wins.
  The JSON files are `.orvlet/config.json` (the row's `.toml` spelling is an example, not
  implemented); `/debug-config` names the layer by file path, not by the marker name.
  `apps/orvlet-cli/packages/adapters/test/project-root-markers.test.ts` and
  `config-provenance.test.ts` cover the invalid-marker and provenance rules (18/18).

## Folder trust fails closed

`isFolderTrustedForAutomation` returns true only for an explicit `trusted` decision for the folder.
A missing file, an unreadable file, an unknown source, an undecided folder and a file without the
`migrated` flag all mean untrusted. The `migrated` flag keeps its single meaning: the desktop has
recorded the projects it already knew as trusted (source `migration`) once, so existing desktop
projects are not prompted retroactively. Nothing is rewritten by this change: every recorded
decision (from the app, `orvlet trust`, worktrees or migration) is read exactly as before.

- A CLI-only user turns on project hooks, project MCP servers (each still needs approval), project
  always-instructions, agent customizations and the trust-gated configuration keys with `orvlet trust
  [path]` (`specs/headless-cli.md`).
- The desktop migrates the file on first contact, as before. A worktree created from an explicitly
  trusted parent is recorded as trusted whether or not the file was migrated.
- The project MCP gate (`bootstrap/src/app/project-mcp-gate.ts`) no longer skips the check on an
  unmigrated host.

## Project MCP approvals cover the working folder and sandbox

The approval fingerprint of a command (stdio) server includes its working folder and its per-server
sandbox (canonical JSON), and Settings → MCP → Project MCP servers shows both ("Sandbox: None" when
there is none). A project therefore cannot loosen a server's sandbox or move its folder after
approval. Existing stdio approvals show **Changed since approved** once and need one re-approval.

## Desktop

The desktop has no second reader of project runtime configuration: the window's Local Host starts
the same agent runtime (`createConfig` with the workspace's working folder), so these rules apply to
desktop tasks too. Desktop services that read the project files themselves (Settings → MCP project
server list, the hook review, configuration inheritance discovery) only list or review declarations;
starting them goes through the agent's gates above. The desktop's own proxy, certificate and storage
settings are user-level settings.

## Verification

- `apps/orvlet-cli/packages/adapters/test/project-config-trust.test.ts`: the hostile
  `.orvlet/config.json` from the report in an isolated HOME results in no proxy, no CA file in the
  provider request or the Bash environment, no storage move (including
  `resolveWorkspaceStorageDir`) and no Full access or allowed tools; one warning names the keys and
  contains no value; project narrowing (`plan`, `disallowedTools`, `false` switches) still applies;
  a deeper file cannot widen an outer one; trust-gated keys apply only after an explicit `trusted`
  decision; user-file values are unaffected.
- `packages/services/test/folderTrust.test.ts`, `apps/orvlet-cli/packages/cli/test/trust-command.test.ts`:
  a missing or unmigrated file trusts nothing; an `orvlet trust` decision without migration is
  honored; existing decisions are kept.
- `apps/orvlet-cli/packages/bootstrap/test/project-mcp-gate.test.ts`: a CLI-only (unmigrated) host
  blocks project servers until the folder is trusted and the server approved.
- `apps/orvlet-cli/packages/bootstrap/test/folder-trust-hook-policy.test.ts`,
  `apps/orvlet-cli/packages/bootstrap/test/always-instructions.test.ts`,
  `packages/services/test/agentCustomization.test.ts`: hooks, project always-instructions and
  project stream rules are off without a trust file and on after an unmigrated `trusted` decision.
- `packages/services/test/gitWorktree.test.ts`: a worktree of a parent trusted with `orvlet trust`
  (no migration) inherits the trust.
