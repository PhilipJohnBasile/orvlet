# Managed policy (administrator settings and requirements)

## Goal

Whoever manages a Mac can fix settings and restrict what Orvlet may do, like Codex's
`managed_config.toml` and `requirements.toml`. Managed policy is an administrator's local files; Orvlet
never fetches policy from a server and never invents an organization or identity. It is not a
security boundary against the logged-in user (who can run other software), but Orvlet itself never
works around it.

## Files

| File | Purpose | Location (first existing wins) |
| --- | --- | --- |
| `managed-settings.json` | Fixes desktop settings to values (`packages/services/src/setting/managedPolicy.ts`) | `ORVLET_MANAGED_POLICY_FILE`, else `/Library/Application Support/Orvlet/`, then `/etc/orvlet/` |
| `managed-requirements.json` | Restricts permission modes, sandbox modes, sandbox network, MCP servers and external agents (`allowedAgents`, `agentPins`; specs/external-agents.md, "Administrator controls") (`packages/shared/src/managed-requirements.ts`) | `ORVLET_MANAGED_REQUIREMENTS_FILE`, else `/Library/Application Support/Orvlet/`, then `/etc/orvlet/` (a Linux remote host's agent: `/etc/orvlet/`; a Windows agent: `%ProgramData%\Orvlet\`; never `/etc/orvlet` on Windows, row 3123) |

The environment variables exist for development and tests only. A packaged app ignores them
(`isPackagedOrvletInstall()` in `packages/shared/src/managed-requirements-node.ts`: the running code
is inside an `.app` bundle, or the process is a bundle's own main executable
`<Name>.app/Contents/MacOS/<Name>`, in any letter case; the development Electron binary under
`node_modules/electron` does not count), because any user can set an environment
variable and would otherwise replace the administrator's file with a permissive one. Outside an
app bundle (a checkout, a plain CLI installed from source, a Linux remote host's agent) they are
still read from each process's own environment; an administrator who must hold there relies on the
user not being able to run their own copy of Orvlet at all. The check looks at paths, not at the
code signature: a user who copies the app, renames its bundle folder (for example to
`Orvlet.bundle`) and runs it from there, or extracts the app's sources and runs them with their own
Node, runs their own copy and gets the override, exactly as with a build they make themselves.
Only a Mac where the user cannot run programs of their own choice (application allowlisting) closes
that. Each file is read on the machine that runs the agent: a remote workspace follows
the remote host's files.

### Managed settings

Keys in `managed-settings.json` are validated with the settings patch schema and override the user's
values. `ISettingService.update` drops managed keys from a patch; the raw settings editor
(`specs/raw-config-editor.md`) and Settings → Experimental (`specs/experimental-features.md`) show them
as set by the administrator. An invalid file is ignored (it fixes nothing).

An entry may also be written `{ "value": X, "locked": true|false }` (exactly those two keys; row 3121).
`locked: true` behaves like a plain value. `locked: false` is an administrator **default**: it applies
while the user has not chosen the setting (the key is absent from the user's settings file) and the
user may change it. Defaults are never written into the user's file by an unrelated save, so removing
the default later does not leave a stale copy. A key that is both locked and defaulted is locked. Only
locked keys are reported by `getManagedSettings()` and shown as set by the administrator.

Row 3121 renderer qualification uses a disposable background-acceptance profile:
an unlocked true memory default (opposite the built-in false default) is visible
and editable, remains absent from user settings until chosen, and a false user
choice survives app restart under the same true policy. A locked update-check
setting is a separate control. This does
not qualify packaged policy delivery or an installed device profile.


## Sources: files or a configuration profile

Orvlet is a macOS app. The same two documents may be delivered as files (above) or as one
**device-level configuration profile** for the preference domain `dev.orvlet.app` (rows 3122, 3172):
macOS writes the payload to `/Library/Managed Preferences/dev.orvlet.app.plist`, and Orvlet reads it
with `plutil` (a local tool, no network). The payload's top-level keys are `settings` (the
managed-settings document) and `requirements` (the managed-requirements document); any other key is
refused. User-level profiles (`/Library/Managed Preferences/<user>/…`) are never read. A profile
cannot hold `null`; use a file for such a value. `ORVLET_MANAGED_PREFERENCES_DIR` redirects the folder
for development and tests only (ignored in a packaged app, like the other overrides).

- Orvlet does not merge sources. A profile together with either file is **refused**: the
  requirements fail closed (least permissive), the settings apply nothing, and the desktop app
  refuses to start naming the profile and the file(s).
- **Startup.** The desktop app reads the policy before any window opens. It refuses to start,
  printing the reason to stderr and showing an error box, when the policy cannot be enforced: a
  profile and a file together, an unreadable or invalid profile, an unreadable or invalid
  requirements file, an unreadable managed-settings file, or a managed-settings value that fails
  validation. Unknown settings keys are ignored. Otherwise it records the policy's SHA-256
  fingerprint in `~/.orvlet/cli/managed-policy-loaded.json`.
- **Windows** (rows 3123, 3172). Files are read from `%ProgramData%\Orvlet\`. A machine policy value
  `HKLM\SOFTWARE\Policies\Orvlet` → `Policy` (REG_SZ) holds one JSON document with the same keys as a
  macOS profile payload (`settings`, `requirements`). A local `reg query` (by absolute path,
  `%SystemRoot%\System32\reg.exe`, never through `PATH`) only tells whether the value exists, so the
  common no-policy case stays fast. When it exists, the value is read exactly through the .NET
  registry API (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile
  -NonInteractive -EncodedCommand`, 64-bit registry view, `PSModulePath` cleared), which returns
  its kind and its text as UTF-8 in base64: `reg query` prints values in the OEM code page when its
  output is a pipe (so `é` arrives as another byte and characters outside that code page as `?`)
  and splits a value that contains line breaks over several lines, so its text output is not
  used as the value. A value of another type (`REG_EXPAND_SZ`, `REG_DWORD`, ...), empty, or
  invalid JSON is refused; a JSON document with line breaks is accepted. A value that exists but
  cannot be read exactly is refused (fail closed). A registry value together with either file is
  **refused** (fail closed), exactly like a profile and a file. `orvlet policy templates <dir>` also
  writes `windows/orvlet.admx` and `windows/en-US/orvlet.adml` for Group Policy; the ADMX declares
  `windows:SUPPORTED_Windows_10_0` from `Microsoft.Policies.Windows` (Windows' own `windows.admx`).
  Windows desktop builds of Orvlet are not shipped. Row 3123's reader was run on Windows 11 against
  real registry values under a test key in `HKCU` (the machine key `HKLM\SOFTWARE\Policies\Orvlet`
  and a Group Policy import need an administrator) and a real `%ProgramData%\Orvlet` file:
  `packages/shared/test/managedPolicyWindowsRegistryLive.row3123.test.ts` (win32 only). The key is
  a code-level test option (`registryKey`, `HKLM` or `HKCU` only), never an environment variable,
  so a user cannot point Orvlet at a key they control. Known gap: the file folder comes from the
  `ProgramData` environment variable, which a user can change for their own processes.

## Tooling: `orvlet policy`

Local files only; no runtime, provider, storage or network.

- `orvlet policy show [--json]`: the effective source (files, profile, none or refused) with exact
  paths, the SHA-256 fingerprint, the settings the administrator locks and defaults, rejected keys,
  what the requirements do, and whether the Local Host loaded this fingerprint ("Restart Orvlet to
  apply the installed policy" when it loaded an older one). Exit 1 when the policy would stop startup.
- `orvlet policy check <file> [--json]`: validates one `managed-settings.json` or
  `managed-requirements.json` offline and prints what it will do; exit 1 and the exact problem when
  not.
- `orvlet policy templates <dir> [--settings <file>] [--requirements <file>]`: writes
  `macos/orvlet.mobileconfig`, a device profile for `dev.orvlet.app` with the same keys, plus the
  Windows ADMX/ADML templates. The files are
  checked first and a `null` value is refused.
- `orvlet policy settings [--scope all|settings|requirements] [--json]`: prints the catalog of every
  managed-policy-manageable key (`managed-settings.json` keys derived from the settings patch schema
  plus `managed-requirements.json` keys such as `enablePreviewTunnel`, `allowedProviders`,
  `allowedTextGeneratorProviders`, and `allowedTextGeneratorModels`), along with each key's scope,
  value type, default value, and English description (`packages/shared/src/managed-policy-settings-catalog.ts`).
- `orvlet uninstall` already lists what it removes and keeps all task data (`specs/cli-uninstall.md`).

## Administrator switches (row 3125)

Booleans in `managed-requirements.json`; `false` turns the feature off and fails closed (an unreadable
file turns them all off). Absent allows.

- `allowRemoteAccess`: remote control and LAN/Tailscale sharing. The listener binds loopback only,
  only loopback is offered as an address, paired devices are dropped, and pairing is refused. Settings →
  Remote control says "Not allowed by your administrator."
- `allowWebhookIntake`: the local webhook port. Webhook, GitHub webhook and MCP-event automations do
  not listen and show "Not allowed by your administrator."
- `allowCookieImport`: importing browser cookies (Chrome/Chromium, Safari and Firefox). The import
  returns before any browser profile, cookie file or Keychain entry is touched.
- `enablePreviewTunnel`: local-first loopback preview tunnel (`/api/preview/tunnel`, `specs/preview-loopback-tunnel.md`).
  `false` (or an unreadable/invalid policy file or `managed-settings.json` lock of `enablePreviewTunnel: false`)
  fails closed, refuses new tunnel upgrades with `x-orvlet-tunnel-disabled: 1`, and immediately terminates
  all active tunnel sockets via the live policy watcher.

Settings disables the local webhook port and browser import controls proactively and shows
"Not allowed by your administrator." when the effective Local Host requirements block them.
The read-only `useLocalManagedPolicy` hook reads the base, window-local Host's public
`systemService.getCommandSandboxSettings({}).managedRequirements` projection, never the active
remote workspace's policy. It keeps only a component-lifetime view, refreshes on window focus,
and discards responses after disposal or a newer read. On a Host change, pending read, missing
requirements projection or failed request, these controls stay disabled with a checking or
unavailable message; an unknown policy never invents an administrator denial. Explicit `null`
requirements means no policy. The shared `isManagedFeatureAllowed` decides known feature limits,
including the Host's existing invalid-file fail-closed requirements. Import confirmation and
webhook commits also respect this presentation gate. Remote pairing uses its existing platform
state's `blockedByAdministrator` flag even when the loopback listener is running.

Main and the Local Host retain all admission, policy loading and persistence authority. This adds
no policy writer, shared cache, broadcast, migration or change to saved user settings. The existing
backend guards recheck actual operations independently of this Settings projection.


### Managed requirements

```json
{
  "version": 1,
  "allowedPermissionModes": ["build", "edit"],
  "allowedSandboxModes": ["read-only", "workspace-write"],
  "allowedSandboxNetwork": ["off", "allowlist"],
  "mcpServerAllowlist": ["github", "filesystem"],
  "allowedAgents": ["codex", "claude-code"],
  "allowedProviders": ["local-openai-compatible", "anthropic"],
  "agentPins": { "codex": { "command": "/usr/local/bin/codex", "args": ["app-server"], "env": { "TEAM": "research" } } },
  "plugins": {
    "role": "developer",
    "teamMarketplaces": { "acme-tools": { "source": "git", "url": "https://git.example.com/acme/plugins.git" } },
    "allowed": [{ "id": "*@acme-tools" }, { "id": "profiler@acme-tools", "roles": ["developer"] }],
    "revoked": ["old-linter@*"]
  }
}
```

- Every field is optional; an absent field restricts nothing. A list must name at least one value,
  except `mcpServerAllowlist`, where `[]` allows no MCP server.
- Permission modes: `build` (Ask before changes), `edit` (Accept edits), `auto`, `yolo` (Full
  access), ordered from least to most permissive. Plan mode is always allowed because it only
  restricts.
- Sandbox modes and network settings are those of `specs/command-sandbox.md`, ordered
  `read-only` < `workspace-write` < `full-access` and `off` < `allowlist` < `on`.
- MCP servers are matched by server name (the key in the MCP settings). Orvlet's built-in servers
  (`node_repl`, `apple_data`, `computer-use`) are exempt, as for the extension allowlist
  (`specs/extension-allowlist.md`).
- **Model providers, text generators, and external agents**: `allowedProviders` names provider ids; a provider
  outside the list is shown on its Settings card with "Not allowed by your administrator." and a
  model request through it is refused before any credential is resolved or the provider starts.
  `allowedTextGeneratorProviders` and `allowedTextGeneratorModels` restrict dedicated lightweight
  text generators (`specs/text-generators.md`) by provider/driver kind or generator id and by model
  id; disallowed generators are refused before secret resolution or HTTP egress.
  `allowedAgents` does the same for external agent ids (`specs/external-agents.md`), and
  `agentPins` fixes an agent's command, args and environment. Task history is never removed.
- **Plugins** (`plugins`, all optional; Claude's organization plugin directory, done locally):
  - `teamMarketplaces`: marketplaces (`git` with `url`/`ref`, `github` with `repo`/`ref`, or a
    `directory` with an absolute `path`) declared for everyone on this Mac, like the user's
    `plugins.extraKnownMarketplaces` (the administrator's id wins). Declaring a source fetches
    nothing; refreshing or installing from it is the usual explicit action.
  - `role`: this computer's role, chosen by the administrator. Orvlet has no accounts and never
    infers a role or an organization.
  - `allowed`: approved plugin ids (`<name>@<marketplace>`, `*` matches any run of characters);
    a rule with `roles` applies to those roles only. Absent means every plugin is approved.
  - `revoked`: plugin ids that are never installed or enabled, whatever else allows them.
  A blocked plugin is shown with "Revoked by your administrator." or "Not approved by your
  administrator[ for the role “…”]." and is off: its skills, commands, hooks and MCP servers are not
  loaded, even when it was installed and enabled before the policy changed.
- **Restricted profile** (`restrictedProfile`, optional): `{ "required": true, "userExceptions":
  false }` keeps the restricted profile (`specs/restricted-profile.md`) on for everyone on this
  computer; `userExceptions: false` means none of the user's exceptions applies. The combined loader
  `loadManagedRequirements` returns these requirements narrowed by an active profile (no Full access
  or Auto, sandbox at most `workspace-write`, network `off`, only excepted MCP servers) with
  `appliedRestrictedProfile: true`, so every enforcement point below also enforces the profile, and
  refusals then name the profile. `loadAdministratorRequirements` reads the file alone (used to
  decide whether the user's own sandbox settings may be saved and for an excepted MCP server's own
  sandbox).
- **Managed hooks** (`hooks`, optional; ledger row 1647): lifecycle hooks (`specs/hooks.md`) every
  task on this computer runs. `events` maps an event name to matchers exactly like the user's
  `hooks.events` (`command` or `process` hooks with `matcher`, `timeoutMs`, `statusMessage`,
  `onFailure`, `enabled`); `timeoutMs` is their default timeout. A minimal guard policy:

  ```json
  {
    "version": 1,
    "hooks": {
      "events": {
        "PreToolUse": [
          { "matcher": "Bash", "hooks": [{ "type": "command", "command": "/usr/local/bin/release-guard", "statusMessage": "Company release guard", "timeoutMs": 5000 }] }
        ]
      }
    }
  }
  ```

  - **Guards fail closed by default.** A managed hook without `onFailure` is `block`: when it cannot
    start, times out, exits with a status other than 0 or 2 or prints invalid hook output, the tool
    call, prompt or model switch it guards is denied naming the hook (`specs/hooks.md`, "Fail-closed
    hooks"). The administrator may write `"onFailure": "allow"` for a hook that should only warn.
  - They run whatever the user's `hooks.enabled` says, also with the restricted profile active,
    in safe mode and in headless restricted mode, and before the user's, workspace and plugin hooks
    of the same event. The configuration factory (`applyManagedHooks` in
    `apps/orvlet-cli/packages/adapters/src/config/config-factory-support.ts`) attaches them as the
    runtime-only `hooks.managed`, which no user or project file can set, and the app runtime
    configuration keeps them even when a caller supplies its own hook configuration.
  - Their transcript rows name the source "Administrator" (`sourceKind: "managed"`). They are not
    listed or editable in Settings → Hooks, and like project and plugin hooks they cannot replace an
    MCP tool result.
  - A file that fails to validate fails closed as below and runs no managed hook.
- **Update controls (row 3126).** In managed-settings, locking `automaticUpdateCheckEnabled` to `false`
  turns the update check off (automatic and the Check for updates click answer "Update checks are
  turned off by your administrator." and make no request) and Settings shows it "Set by your
  administrator." `updateFeedUrl` (https only, read from the managed file, never the user's
  settings) moves where the signed feed and its signature are fetched; the official public key still
  verifies them, nothing installs automatically, and a bad mirror disables checks instead of falling
  back silently.
- **Fail closed.** A file that exists but cannot be read or does not validate applies the least
  permissive requirements (Ask before changes, Read only, network off, no MCP servers, no plugins
  approved), and the error
  is logged by the agent and shown in Settings → Command sandbox.

## Enforcement (single owner per decision)

| Decision | Owner | Behavior |
| --- | --- | --- |
| Permission mode of a new task | bootstrap `resolveAppRuntimeConfig` | A requested, persisted or configured mode that is not allowed starts as the least permissive allowed mode. |
| Changing the mode (menu, ⌃⇧M, `/mode`, protocol, ACP) | core `applyRuntimeExecutionState` | Refused with "Your administrator doesn't allow “Full access” on this computer." The mode is unchanged and nothing is persisted. |
| Granting Full access from a permission prompt | core `grantPermissionFullAccess` | Refused with the same sentence when `yolo` is not allowed. |
| Resuming a task | core `resumeSession` | A stored mode that is not allowed continues as the least permissive allowed mode. |
| Tool-call checks | core `readRuntimePermissionMode` / `readRuntimeExecutionState` | Always read the clamped mode, whatever reached the configuration. |
| Sandbox of each command | adapters `CommandSandboxSettingsStore.resolve` | The task, project or default policy's mode and network become the least permissive allowed ones (`applyManagedSandboxRequirements`); this applies even when the user's settings file is invalid. |
| Leaving the sandbox (`dangerouslyDisableSandbox`, the on-failure retry) | core Bash handler (`assertLeavingSandboxAllowed`, `askToRetryOutsideSandbox`) with the store's `managedLimits` | Without `full-access` in `allowedSandboxModes`, an escape is refused before it asks and the retry is never offered. |
| Turn grants (RequestPermissions) | core `RequestPermissions` handler | Folder grants need `workspace-write` allowed; host grants that add network need `allowlist` allowed. Refused without asking otherwise. |
| Saving sandbox settings or permission profiles | Host `createCommandSandboxSettingsAccess().set` | Refused when the mode or network is not allowed. The view's `effective` policy is the clamped one. |
| Plugins loaded by a session, listed or refreshed | adapters `NodePluginAdapter.discoverPluginsSync` (policy read by `createConfig` into `config.plugins.managed`) | A blocked plugin is `enabled: false` with `managedBlockReason`; nothing of it is loaded. Every list, overview and session start re-reads the file, so a revocation disables an installed plugin on the next refresh. |
| Installing a plugin (Settings, `orvlet plugin install`, PluginManager, links) | bootstrap `installOrvletMarketplacePlugin` | A blocked plugin is refused with diagnostic `plugin_blocked_by_administrator` before anything is fetched or written. Dependencies it pulls in are checked when loaded (a blocked dependency stays off). |
| Turning a plugin on | bootstrap `setOrvletPluginEnabled` | Refused with the reason; nothing is written. Turning it off is always allowed. |
| Sandbox of stdio MCP servers | adapters `effectiveMcpServerSandbox` (`specs/mcp-sandbox.md`) | A server's sandbox is clamped like a command's; without `full-access` allowed, a server with no sandbox runs in the least permissive allowed mode (built-in servers exempt). |
| Starting MCP servers | bootstrap `filterMcpServerMapByManagedRequirements` (after the extension allowlist) | A server not on the list is never started or connected; logged as `mcp.managed_requirements.blocked`. |
| Starting a model request | Host `createProviderRequestAuthResolver` | A provider outside `allowedProviders` is refused with "Not allowed by your administrator." before the provider starts or a credential is resolved. |
| Listing model provider cards | Settings → Model providers | A blocked provider card shows "Not allowed by your administrator." (`providerManagedBlockedReason`). |
| Listing or starting an external agent | services `ExternalAgentService` and bootstrap `external-agent-binding` | A blocked agent shows the same message, cannot start, and keeps its history; `agentPins` fixes its command. |

The requirements are read when an app (session runtime) is created, and by the sandbox store and the
Host on every resolve or save, so a changed file applies to the next command or save; a running
task's permission mode follows the file of its session start or resume.

## Interface

- The composer's mode menu reads the requirements through the workspace's command sandbox view
  (`CommandSandboxSettingsView.managedRequirements`): a disallowed mode is disabled with "Not allowed by
  your administrator." and ⌃⇧M skips it.
- Settings → Plugins shows the block reason under a blocked plugin and disables its switch while it is
  off.
- Settings → Command sandbox shows "Your administrator limits the sandbox choices on this computer"
  (with the file error when there is one) and disables disallowed modes and network choices with
  "(not allowed by your administrator)".

## Verification

- `tests/managed-file-override.test.ts`: code inside an `.app` bundle or the app's executable is a
  packaged install and the development Electron binary is not; a packaged install ignores both
  override variables and reads only `/Library/Application Support/Orvlet/` and `/etc/orvlet/`; a
  checkout still reads the override.
- `apps/orvlet-cli/packages/bootstrap/test/managed-plugin-policy.test.ts`: a local marketplace in an
  isolated home: a revoked installed plugin is off on the next list with no hooks or MCP servers,
  cannot be turned on and comes back to the user's own choice when the revocation is lifted; a role
  rule decides whether a plugin may be installed; an invalid file approves no plugin; a team
  directory marketplace is declared and installable.

- `apps/orvlet-cli/packages/bootstrap/test/managed-requirements.test.ts`: a real app with a real
  session store and a scripted loopback model: a new task asked for Full access starts in Ask
  before changes; changing to Full access is refused and nothing changes; a task saved in Full
  access without requirements resumes in Ask before changes under them; the MCP filter keeps only
  listed and built-in servers.
- `apps/orvlet-cli/packages/adapters/test/sandbox/managed-requirements-sandbox.test.ts`: the sandbox
  store clamps a full-access project and a task profile, including with an invalid settings file.
- `packages/services/test/managedRequirementsMdm.test.ts`: the file loader (missing, valid,
  invalid → fail closed), and the Host sandbox settings access refusing a disallowed save and
  reporting the clamped effective policy.

### Browser and Host entry points

Managed-policy file loading and its runtime helpers are exported only through
`@orvlet/services/node`. The browser-safe `@orvlet/services` entry retains the
`ManagedPolicyResult` type, never the Node implementation. Renderers consume
settings through `ISettingService`; they do not read policy files or import a
filesystem shim. Policy enforcement and precedence remain Host-owned and unchanged.
A browser-bundle regression rejects Node built-ins and evaluates the public entry
without a Node `process` global.
