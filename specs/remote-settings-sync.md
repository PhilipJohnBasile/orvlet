# Sync settings to a remote host

## Goal

A remote workspace's agent runs on the remote host and reads that host's own settings. A user who
tuned how the agent behaves on this Mac can copy those settings to a remote host in one step,
alongside the existing MCP server, skill, plugin and model-provider copies. Nothing machine-local
is copied, nothing is copied without the user choosing it, and the remote host keeps its own
machine-local values.

## Owner and path

- The **remote Host** owns its settings (`setting.json` in its own data folder). The copy is one
  `setting.update` call to that Host through the remote workspace's services
  (`useWorkspaceServices(path, remoteSessionId, workspaceIdentity, remoteTarget)`), the same RPC the
  Settings page uses. The desktop never writes the remote file itself.
- The **local Host** is only read (`setting.get`).
- The merge is one pure function, `buildRemoteSettingsPatch(local, remote, groups)` in
  `@orvlet/shared/remote-settings-sync`: it takes both hosts' settings and the chosen groups and
  returns the patch. Nested settings are merged field by field, so the remote host's own
  machine-local fields in the same object survive.

## What is copied (groups)

| Group | Settings | What the remote Host uses it for |
| --- | --- | --- |
| Agent behavior | `askUserQuestionAutoResolutionEnabled`, `autoCompactThresholdPercent`, `autoCompactStrategy`, `attachmentTokenBudget`, `memoryEnabled`, `memoryAutoRecallEnabled`, `historyPersistence`, `nativeSearchEnhancementsEnabled`, `dynamicWorkflowsEnabled` | Session runtime preferences of every task on that host |
| Web search | `webSearch.backend`, `webSearch.useProviderSearch`, and `webSearch.searxngUrl` only when it is not a loopback address | The WebSearch backend choice |
| Prompt-injection warnings | `promptInjection` | Warnings on untrusted content |
| Git worktrees | `gitWorkflow` except `worktreeRootDirectory` | Worktree branch prefix, fetch, cleanup, commit and pull request instructions |
| Output style | `outputStyle.defaultStyleId` | The default output style (a style that does not exist on the remote host reads as Default there) |

A setting that is not set on this Mac is not sent; the remote keeps its value.

For `gitWorkflow.submoduleInitForNewWorktrees`, only the global `mode` is
portable. The `projects` map belongs to each Host and is never copied, including
entries keyed by remote workspace identities. Syncing the global mode merges it
over the remote object's existing fields and preserves every remote project
override. An explicit legacy boolean is normalized to the global mode when no valid
new mode is present (`true` means Recursive, `false` means Skip); an absent preference
is not sent. No path or identity is remapped between hosts.

## Never copied (machine-local)

- **Paths**: recent projects, last workspace session, data folder, model library folders, the
  worktrees folder, CA certificate paths, and anything else that names a location on this Mac.
- **Credentials**: API keys, tokens and the `webSearch.savedKeys` list (keys live in each host's
  credential store; the remote keeps its own).
- **Local providers and local servers**: model providers on loopback addresses (the existing
  provider copy already leaves them out, `withoutMachineLocalProviders`), and a loopback SearXNG
  URL.
- **This Mac's hardware, OS and window state**: network proxy and certificates, GPU acceleration,
  Computer Use, Apple data connectors, the engine image model, voice, notifications, appearance,
  shortcuts, windows, onboarding flags.

The groups are an allowlist: a setting added later is machine-local until it is added to a group
here.

## Interface

- The remote project's menu in the sidebar (next to Sync Skill, Sync MCP and Sync Plugin) has
  **Sync settings…**.
- The dialog lists the groups with a checkbox each (all checked), and for each group the settings
  that differ between this Mac and the remote host, as "setting: remote value → this Mac's value".
  A group with no differences says "Already the same". **Sync** sends the patch once; the result is
  "Synced N settings to <host>" or the Host's error. Nothing is retried. The dialog reads both hosts
  again when it opens, so it never shows stale values.
- The change applies to tasks started on the remote host after the sync (sessions read their
  runtime preferences when they start).

## Verification

- `tests/remote-settings-sync.test.ts`:
  - the patch keeps only allowlisted settings, merges nested settings so the remote's machine-local
    fields survive, and leaves out paths, a loopback SearXNG URL, the worktrees folder and
    saved-key metadata; only the chosen groups are sent;
  - with `ORVLET_TEST_SSHD=1` (and the remote server bundle built with
    `pnpm --filter @orvlet/server build:remote`): an unprivileged `sshd` on 127.0.0.1
    (`tests/support/unprivilegedSshd.ts`) serves a scratch remote home in which the real remote
    server bundle runs, reached with the desktop's own SSH backend, host-key check and RPC client
    (`createRemoteBackend`, `connectRemote` without the deploy step). This Mac's settings come from
    the real settings service in another scratch home; the sync goes through the remote Host's
    `setting.update`, the Host reads the values back, and the remote host's `setting.json`, read over
    SSH, has the copied settings while keeping its own SearXNG URL and worktrees folder.
- `packages/ui/test/remoteSettingsSyncDialog.test.ts`: the dialog lists the differences per group,
  never offers machine-local settings, sends one patch with only the checked groups, and reports the
  result.
