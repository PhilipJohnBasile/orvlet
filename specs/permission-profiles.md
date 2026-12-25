# Permission profiles

## Goal

A permission profile is a named bundle of the settings that decide how far the agent may act
without asking: the command sandbox mode, its network setting and allowed hosts, extra writable
folders, "Run sandboxed commands without asking", and a default approval mode for the composer.
The user picks one per task (composer) or applies one to a project (Settings → Command sandbox),
instead of setting five controls every time.

A profile never grants more than the user chose. Choosing a profile that allows more than the
project's current settings needs the same explicit confirmation as choosing Full access, and the
runtime refuses a task whose profile widens access without that confirmation.

Reference: Codex `permissionProfile/list` and `active_permission_profile`.

## Profiles

A profile has an id (lower-case letters, digits and `-`, at most 40 characters), a `name`, an
optional `description` and:

| Field | Meaning |
| --- | --- |
| `mode` | Command sandbox mode: `read-only`, `workspace-write` or `full-access` (`specs/command-sandbox.md`). |
| `network` | `off`, `allowlist` or `on` (default `off`). |
| `allowedDomains`, `networkPresets` | Hosts for `allowlist`, validated exactly like the sandbox policy. |
| `extraWritableRoots` | Absolute folders Workspace write may also change. |
| `autoApprove` | "Run sandboxed commands without asking" (default off). |
| `approvalMode` | Optional composer default: `ask` (Ask before changes), `edit` (Edit automatically) or `full` (Full access). Absent keeps the composer's mode. |
| `denyRead` | Paths nothing may read (`specs/command-sandbox.md`, "Deny-read rules"), added to the project's own entries; it only narrows. |

Built-in profiles (always offered, never stored, ids reserved):

| Id | Name | Sandbox | Network | Without asking | Approval |
| --- | --- | --- | --- | --- | --- |
| `read-only` | Read only | Read only | off | off | Ask before changes |
| `workspace` | Workspace | Workspace write | off | on | Edit automatically |
| `full-access` | Full access | Full access (no sandbox) | on | off | Full access |

User profiles live in the command sandbox settings file (`~/.orvlet/cli/command-sandbox.json` on
the machine that runs the agent) under `permissionProfiles: { "<id>": Profile }` (at most 50),
validated by `packages/shared/src/command-sandbox.ts`. Like the rest of that file, a repository
cannot define or change a profile: only the user-level file is read. The Host writes it through
`ISystemService.setCommandSandboxSettings({ scope: "profile", id, profile | null })`, atomically and
never over an invalid file.

## Widening

`permissionProfileWidening(current, profile)` (`packages/shared/src/permission-profiles.ts`) lists
in plain English everything the profile allows that the current sandbox policy does not:

- a less restrictive sandbox mode (Read only < Workspace write < Full access), for example "Shell
  commands run without the sandbox";
- for a sandboxed profile: a less restrictive network (off < allowlist < on), or with both on
  allowlist, hosts or presets the current policy does not list;
- for Workspace write: writable folders the current policy does not have (a current Full access
  policy already writes everywhere, so folders never widen it);
- "Run sandboxed commands without asking" when the current policy does not run sandboxed commands
  without asking.

An empty list means the profile only restricts or keeps what the project allows. The approval mode
is compared by the composer (below), because the runtime never receives it.

## Per task

```text
composer Permissions menu → draft choice (renderer memory, per workspace)
createSession.permissionProfile = { id, allowWidening? }   (v4, additive)
CLI createRecord (owner of the session runtime):
  read the settings file, resolve id (built-in or user) → snapshot { id, name, policy }
  widening = permissionProfileWidening(project's effective policy, profile)
  widening ≠ ∅ and !allowWidening → refuse: "The permission profile <name> allows more than this
    project's settings (…). Confirm it in the composer first."
  persist <cli storage>/session-permission-profiles/<sessionId>.json (0600) before the runtime starts
  runtimeConfig.permissionProfile = snapshot → the execution port answers every command sandbox
    question for this task with the snapshot's policy (source "task")
resume → the snapshot, never the file; a fork copies it; purging a temporary chat deletes it
```

- **One owner.** The CLI runtime that owns the session resolves and keeps the snapshot; the Host and
  renderer only forward the id. Editing or deleting the profile later never changes a task that
  already uses it.
- **One path.** The snapshot replaces the project policy inside the execution port's
  `resolveCommandSandbox` (scope field `taskPolicy`), so the Bash tool, interactive terminals,
  formatters, the debugger, Git reads, the privacy-egress check and the permission check (automatic
  approval, `dangerouslyDisableSandbox`) all see the same policy. Subagents share the task's port;
  workflow actors created for the task get the same snapshot.
- **What stays from the project.** Multi-folder project folders (`specs/multi-folder-projects.md`),
  folders the user allowed outside the project (`specs/tool-approvals.md`), project permission rules,
  the network allowlist rules (`NetworkAccess`) and the shell environment policy
  (`specs/shell-environment-policy.md`) still come from the project; the profile only replaces the
  sandbox mode, network, hosts, extra writable folders and automatic approval.
- **Unreadable.** A snapshot that exists but cannot be read refuses the resume with "The permission
  profile of this task could not be read." (fail closed). An unknown id refuses creation with
  "Permission profile <id> was not found." and no session is kept. An invalid settings file refuses
  a create that names a user profile; built-in profiles still resolve, and their widening is
  measured against the built-in Full access fallback, so only narrowing built-ins pass unconfirmed.
- **Capability.** The agent advertises `runtimeCapabilities.permissionProfiles`. The Host forwards a
  createSession that names a profile only to an agent that does; otherwise the command is refused
  with `proto.permissionProfilesUnsupported` (an older agent would drop the field and run the task
  with the project's settings).
- **Snapshot.** The conversation snapshot carries `config.permissionProfile = { id, name }`
  (additive) so the composer shows a read-only chip "Permissions: <name>".

### Composer

- The new-task composer has a **Permissions** menu next to the agent Profile menu: **Project
  settings** (no profile; the default), the built-in profiles and the user profiles, each with its
  description. The list and the project's current policy come from the command sandbox settings of
  the Host that runs the workspace (`useCommandSandboxSettings`).
- Choosing a profile computes the widening against the project's effective policy and compares its
  `approvalMode` with the draft's mode:
  - nothing wider and no approval mode above the draft's mode, or an `ask`/`edit` approval mode
    (user choices, like a user agent profile): applied at once, with the "Mode: …" toast when
    the mode changes;
  - a widening list or `approvalMode: full`: the confirmation dialog opens. Its title is "Use Full
    access for this task?" when the profile asks for Full access, otherwise "Use <name> for this
    task?"; it lists every widening, says it applies to this task only, focuses **Keep current
    permissions** and offers **Use <name>**. Confirming chooses the profile with
    `allowWidening: true` and applies Full access through the mode menu's own path; keeping leaves
    both unchanged.
- The choice belongs to one draft: it resets to Project settings after the task is created, and a
  new task never inherits a profile (or Full access) from an earlier draft. The prewarmed draft
  session is rebuilt when the choice changes, as for agent profiles.
- The menu is hidden for external agents (they run their own tools) and when the Host does not
  offer command sandbox settings.

## Per project

Settings → Command sandbox → **Permission profiles** lists the built-in and user profiles with a
summary of each. **Apply to project** copies the profile's sandbox fields into the project's own
policy (the project keeps its environment policy) and records the profile id as `policy.profile`;
the page then says the project's settings were applied from that profile. Later edits to the
profile do not change the project, and changing a sandbox field of the project by hand drops the
label. When the profile widens the project's current policy the same confirmation ("Use <name> for
this project?") opens first. A profile's approval mode is not a project setting and is ignored here.

**Save as profile** stores the project's (or the default's) current sandbox fields as a user profile
under a name the user types (the id is derived from the name; a name that matches a built-in gets
its own id); saving an existing name replaces that profile after a confirmation. User profiles can
be deleted after a confirmation; built-in profiles cannot be edited or deleted.

## Coexistence

- **Agent profiles** (`specs/agent-profiles.md`) choose instructions, tools, model and a default
  composer mode; permission profiles choose the sandbox. Both can be chosen for one task. Neither
  can raise the other: an agent profile's read-only enforcement still denies writes in a Workspace
  permission profile, and a permission profile's Full access still needs its own confirmation.
- **Multi-folder projects** keep their folders under every sandboxed profile.
- **Remote workspaces** read and write the remote host's file; the snapshot is taken by the remote
  agent. Keys follow `workspaceIdentity?.trim() || workspacePath`.

## Verification

- `tests/permission-profiles.test.ts` (run with `tsx --test`): schema (reserved ids,
  limits), built-ins, profile lookup, and the widening rules (mode, network, hosts, folders,
  automatic approval; Full access current policy; narrowing profiles produce no widening).
- `apps/orvlet-cli/packages/adapters/test/sandbox/permission-profile-task-policy.test.ts`: a task
  policy replaces the project policy (source `task`) but keeps the project's environment policy,
  project folders and enforcement detection; an invalid file does not remove a task policy.
- `apps/orvlet-cli/packages/bootstrap/test/session-permission-profile.test.ts`: snapshot creation,
  refusal of an unconfirmed widening, acceptance with `allowWidening`, a narrowing profile without
  confirmation, unknown id, an unusable settings file, resume from snapshot after the file changed,
  corrupt snapshot refusal, fork copy.
- `apps/orvlet-cli/packages/bootstrap/test/v4-permission-profile-memory.test.ts` (the real agent over
  stdio, a scripted model, real `sandbox-exec`): v4 `createSession` refuses an unconfirmed widening
  and an unknown id, a confirmed Workspace profile runs Bash as `workspace-write` in a project whose
  own setting is Full access, and a narrowing Read only profile needs no confirmation and denies a
  write even in Full access mode.
- `packages/ui/test/permissionProfileChoice.test.ts`: the composer decision (apply, confirm for
  widening, confirm for Full access) and the draft store (confirmation carried, reset).
- `scripts/verify-task-policy-controls.mjs`: isolated Electron qualification of the production
  composer picker and Command sandbox settings, using the real sandbox settings access service in
  a disposable home. Checks cover named-profile save/reload, explicit widening confirmation and
  cancellation, draft isolation/reset and existing-task display. The real stdio runtime test above
  separately qualifies session snapshots and enforcement. The fixture does not claim a packaged
  full application or live remote host.
- The `--joined` mode of that script launches the actual built desktop application with an isolated
  home and a scripted loopback model. It selects a profile through the production composer, submits
  a real task through SessionPane, the workspace connection lease, Local Host and agent, observes
  the persisted snapshot in the existing-task chip, and checks that a new draft resets its choice.
  The reset is checked before any application restart by creating another task without the earlier
  profile. After stopping the app and changing the saved profile definition, reopening the original
  task must retain its original profile snapshot.
  It must not replace the command dispatcher or mutate the draft store to manufacture acceptance.
  This is a source-build application gate, not packaged distribution or remote-host qualification.
