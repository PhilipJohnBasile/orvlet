# Plugin manager tool

## Goal

The agent can answer "which plugins do I have?", find a plugin in the marketplaces the user already
added, and — only with the user's explicit approval each time — install, enable, disable or remove
a plugin. Installing or enabling a plugin adds code that runs later (hooks, MCP servers, commands,
skills, agents), so every change shows exactly what it adds or runs and is approved on its own. It
is treated like the secret-file prompt: no "always allow", no Full access, no approval reviewer, no
hook and no notification button can answer it.

## The tool

`PluginManager`, one tool with an `action`:

| Action | Input | Effect | Approval |
| --- | --- | --- | --- |
| `list` | — | installed plugins (id, version, enabled, source, components) and marketplaces the user added | none (read-only, local) |
| `search` | `query` (1–200 characters) | plugins in the added marketplaces whose name, description, category or keywords contain every word of the query, at most 30 | none (read-only, local) |
| `info` | `plugin` (`name@marketplace`) | the plan below for installing or enabling it, without changing anything | none (read-only, local) |
| `install` | `plugin` | installs it (and its dependency closure) from its marketplace | plugin change |
| `enable` | `plugin` | enables an installed plugin in the user configuration | plugin change |
| `disable` | `plugin` | disables it in the user configuration | plugin change |
| `remove` | `plugin` | uninstalls it (cache and data folder removed, like Settings → Plugins → Remove; an inline plugin's directory and `plugins.dirs` entry are removed too) | plugin change |

- The tool is offered in main tasks only (not subagents, workflow actors or external agents), in
  the Full tool set (not Compact or Minimal), and is deferrable by tool search. It is registered
  only where the host passes a plugin manager port (the desktop Host, `orvlet acp` and the CLI).
  A model on a local provider resolves to Compact by default (`specs/provider-neutral-models.md`),
  so it gets the tool only when its **Prompt size** is set to Full.
  `list`, `search` and `info` are read-only and allowed in plan mode; the other actions are refused
  in plan mode like any write.
- `list`, `search` and `info` read only local state: the installed-plugin records, the user and
  workspace plugin configuration, and marketplace manifests already stored on this machine. They
  never fetch a marketplace or a plugin. A marketplace that has not been fetched yet is listed with
  "not fetched yet; refresh it in Settings → Plugins".
- Marketplaces are added, refreshed and removed only in Settings → Plugins (`specs/plugin-sources.md`);
  the tool has no action for them.
- The tool acts on the machine that runs the agent (for a remote workspace, the remote host), with
  the same storage lock and functions Settings → Plugins uses (`apps/orvlet-cli/packages/bootstrap/src/plugins.ts`),
  so a change made by the tool and one made in Settings never interleave.
- It uses the plugin storage the session's plugins were loaded from: the app option
  `pluginStorageRoot`, else `<storage.dir>/cli/plugins` after `--config` overrides. A session started
  with `--config storage.dir=<root>` (for example one condition of `orvlet eval --compare-plugin`)
  lists, searches and changes only that root, never the default storage.

## The plan: exactly what will run

Before a change is asked for, the tool resolves a **plan** from local state (`resolveInput`, so the
approval, the hooks and the handler all see the same plan) and puts it into the tool input as
`plan`. Any `plan` the model sent is discarded and replaced. The plan contains:

- the plugin id, the action, its marketplace, version and description;
- where its files come from: the marketplace's source (for example `github:owner/repo`), and the
  plugin's source inside it: a folder inside the marketplace copy on this Mac, or a Git or archive
  URL with its ref and commit pin when the marketplace entry names one;
- for `install`, every plugin of the dependency closure, each with the same fields;
- the components each plugin adds, read from its files when they are on this Mac (an installed
  plugin, or a plugin whose files are inside an already fetched marketplace): skills, commands and
  agents by name; every hook with its event, matcher and the exact command line; every MCP server
  with its exact command and arguments (or URL); LSP servers with their command;
- `componentsKnown: false` with the sentence "Its files are downloaded when you approve; its
  components are shown before it can run." when the plugin's files are not on this Mac yet;
- `enableAfterInstall`: `true` when every plugin of the closure has `componentsKnown: true`,
  otherwise `false`;
- `digest`: SHA-256 of the canonical JSON of everything above.

The handler recomputes the plan from the current state right before it acts and refuses with "The
plugin changed since you approved it. Nothing was changed." when the digest differs (a marketplace
refresh or a Settings change in between).

`install` first obtains and scans the exact plugin/dependency content after the initial plugin-change
approval. It returns a content review report without installing. The next `install` call requires a
fresh plugin-change approval whose plan includes the report; only then may the Host consume its
one-use review ticket and install those retained bytes. An incomplete report cannot proceed.
`enableAfterInstall: false` still installs the plugin **disabled** and says so: "Installed <id>
disabled. Its files were downloaded; ask to enable it to review what it runs." Enabling it remains a
separate approval whose plan lists the real hooks and MCP servers. Neither approval approves hooks,
tools or MCP servers. Nothing a plugin contains runs before the user has seen its source plan and
content review. A plugin that is installed with `enableAfterInstall: true` is enabled exactly as
Settings → Plugins → Install does.

`remove` and `disable` plans list what stops running (the same component list).

## Approval

- Every `install`, `enable`, `disable` and `remove` call asks, whatever the permission mode (Full
  access and Edit automatically included), project allow rules, a `PreToolUse` hook allow, the
  command sandbox or an earlier answer say. The check runs last, after the secret-file check
  (`specs/tool-approvals.md`); a deny rule or a hook deny still denies.
- The ask has options policy `plugin-change`: **Allow once** and **Deny** only. No "Always allow",
  no session rule, no Full access option or "Other options…", and no workflow-actor Full access.
- `PermissionRequest` hooks are not run for it, and the approval reviewer never answers it (hard
  limit **Plugin install**). Notifications offer no **Approve Once** button (the notification opens
  the task, like a high-risk approval), and with **Require Touch ID … for high-risk approvals** on,
  Allow once asks for Touch ID.
- The prompt: "Allow Orvlet to install a plugin?" (enable, disable, remove likewise) with the plugin
  and, as the request's detail, the plan: source, every hook command, every MCP server command and,
  on the second install approval, the bounded content-review report and its coverage limits.
  "Plugins run code on this Mac with your permissions. Nothing runs until you choose."
- ACP clients receive the same two options (`specs/acp.md`); the SDK's default handler denies.

## Failure semantics

- Unknown plugin or marketplace: a tool error naming it, nothing changed.
- `install` of an installed plugin, `enable` of an enabled one, `disable` of a disabled one: the tool
  answers that nothing needs to change, without asking.
- Install errors (source rejected by `specs/plugin-sources.md`, network failure, escaping paths)
  are returned as the tool result with the diagnostics; nothing is enabled.
- A change applies to tasks started afterwards; the running task keeps the plugins it started
  with, and the result says so.

## Ownership

- `@orvlet/contracts` holds the tool name, schemas and the `PluginManagerPort` interface.
- `@orvlet/core` holds the tool entry (`core/src/tool/handlers/plugin-manager.ts`) and the
  `plugin-change` permission step (`core/src/tool/executor/plugin-change-permission.ts`).
- `@orvlet/bootstrap` implements the port with the existing plugin functions
  (`bootstrap/src/plugin-manager-port.ts`) and passes it to main-task runtimes.

## Proposing a plugin in chat

When a task would clearly benefit from a plugin that is not installed, the model is instructed (tool
description and `modelInstructions`) to `search` the user's added marketplaces, say in its reply
which plugin it suggests and why, and call `install`. That call always raises the plugin-change
approval (Allow once / Deny, with the full plan); that prompt is the install button. Nothing
installs without it, nothing is fetched to make the suggestion (search is local), no telemetry, and a
decline is not retried.

## Verification

- `apps/orvlet-cli/packages/core/test/plugin-manager-proposal.test.ts`: the tool text carries the
  proposal guidance and the install action still requires approval.

- `apps/orvlet-cli/packages/core/test/plugin-manager-permission.test.ts`: the ask in every mode
  (Full access included), with an allow rule and with a `PreToolUse` allow; deny rules kept; the
  `plugin-change` options policy; read-only actions do not ask; PermissionRequest hooks not run.
- `apps/orvlet-cli/packages/bootstrap/test/plugin-manager-tool.test.ts`: a local marketplace in an
  isolated home: list, search, info; the plan shows hook and MCP commands; install enables only
  when components are known; a changed marketplace between approval and run is refused; enable,
  disable, remove; the options (Allow once, Deny).
- `packages/ui/test/permissionPluginChange.test.ts`: the prompt's title, targets (plugin, source,
  hook and server commands), the full plan behind "Show the code", English strings, and that Allow
  once is high risk.
