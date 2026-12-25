# Purge one project's stored state (ledger row 1859)

Settings → Data & storage → **Delete project data…** (and the command palette entry of the same
name) deletes everything Orvlet keeps locally for one chosen project, after listing exactly what
will be removed. It is narrower than **Delete All Data** and than Storage cleanup: one project,
nothing else.

## Product rule

1. The user picks one project (the Recent projects of Settings). The Host lists the plan first
   (`previewProjectStatePurge`): every store with what it holds (files and bytes, task count).
   Nothing is deleted by listing.
2. Deleting needs explicit confirmation of exactly that plan: the dialog shows the list, the user
   ticks "I understand this cannot be undone" and presses **Delete project data**. The call
   (`purgeProjectState`) carries `confirmedPlanId`, the digest of the listed plan; the Host
   recomputes the plan and refuses when it differs ("The project's stored data changed; review the
   list again"), so only what was listed can be removed.
3. It refuses while the project has a running task (index status `running`): "Stop the running
   tasks of this project first." Nothing is removed in that case.
4. It never touches another project's state and never the project's own source folder. Every
   removed path is computed from this project's identity under the data root and is checked to be
   strictly inside the data root and not to contain, equal or sit inside the project folder. A
   remote workspace (a `workspaceIdentity` different from the path) lives on another Host and is
   refused here; a path alone never identifies it.
5. Preserve user data outside the project: memory, settings, providers, credentials, agent data and
   the audit log are not project state and are kept (the audit log is append-only,
   `specs/audit-log.md`).

## State ownership: what is removed

Key = `workspaceIdentity?.trim() || workspacePath` (`AGENTS.md`).

| Item | Location (under the data root `~/.orvlet`) | Removal |
| --- | --- | --- |
| Tasks and transcripts | Task index rows and the agent session history of every task of the project | Each task goes through the existing task deletion (`deleteTask`: tombstone, history deletion, scratch removal, `specs/task-history-deletion.md`) |
| Legacy session snapshots | `v2/sessions/<workspaceHash>/` | Directory removed |
| File history (checkpoints) | `v2/checkpoints/<workspaceHash(path)>/` | Directory removed |
| Task scratch files | `task-scratch/v1/<workspaceOutputsKey>/` | Directory removed |
| Task outputs index | `task-outputs/v1/<workspaceOutputsKey>/` | Directory removed |
| Team board log | `team/<boardKey>/` | Directory removed |
| Config entry | The project's entry in `recentProjects` of `v2/setting.json` | Entry removed, other entries kept |

## Acceptance scenario

Given a temp data root holding state for projects A and B and a source folder for A: preview for A
lists the A items only and deletes nothing; a purge without the matching plan id is refused; with
a running task in A the purge is refused and nothing is removed; with the plan id, A's
directories, tasks and recent entry are gone, B's directories, tasks and entry and A's source
folder are byte-identical; purging again lists nothing to remove.

Real-app proof not covered by tests: the Electron dialog, the RPC path to a running Host, and the
agent process's session-history deletion (`task/deleteHistory`).
