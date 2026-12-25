# Restricted profile (parity row 1496)

## Goal

One explicit, optional high-protection profile for sensitive work, comparable in intent to a
"lockdown" mode: while it is on, the agent's routes out of this machine (web tools, browsing,
connectors, external embeds, cross-task tools, command network) are refused, except for narrow
exceptions the user writes down with a reason and that expire. Risks are visible where the user
decides, and every refusal is made by the layer that would make the connection, so changing an
interface label can never re-enable a route.

The profile is local. It never contacts a service, never invents an organization or an account,
and is not a security boundary against the logged-in user (who can run other software). It is an
overlay: it never rewrites the user's own settings, so turning it off restores them exactly.

## File and ownership

| Item | Location | Owner |
| --- | --- | --- |
| Profile | `~/.orvlet/cli/restricted-profile.json` on the machine that runs the agent | The user: Settings → Privacy & data → Restricted profile (through the Host) and `orvlet restricted-profile` |
| History | `~/.orvlet/cli/restricted-profile.json.history` (earlier versions, newest last, at most 20) | Same writers; read by "Undo last change" / `rollback` |
| Administrator part | `restrictedProfile` in `managed-requirements.json` (`specs/managed-policy.md`) | The administrator |

```json
{
  "version": 1,
  "enabled": true,
  "updatedAt": "2026-10-11T09:00:00.000Z",
  "exceptions": [
    {
      "id": "rpx-1a2b3c4d",
      "kind": "web",
      "target": "docs.example.com",
      "reason": "Reading the API reference for this task",
      "createdAt": "2026-10-11T09:00:00.000Z",
      "expiresAt": "2026-10-18T09:00:00.000Z"
    }
  ]
}
```

- Pure format, validation and decisions: `packages/shared/src/restricted-profile.ts`. Reading,
  locking, writing and history: `packages/shared/src/restricted-profile-node.ts`. The combined
  loader `loadManagedRequirements` (`packages/shared/src/managed-requirements-node.ts`) returns the
  administrator's requirements narrowed by an active profile, plus `administrator` (the file alone)
  and `restrictedProfile` (the state), so the profile and managed policy share one decision path.
- Every decision reads the file again (no cache), so a change applies to the next call in every
  process (agents, the Host, the CLI). Main keeps a copy for synchronous request filtering and
  re-reads it when the file's folder changes; link previews read the file before each request.
- **Fail closed.** A file that exists but cannot be read or does not validate keeps the profile
  **on with no exceptions**, and the error is shown in Settings and `orvlet restricted-profile
  status`. A missing file means off (unless the administrator requires it).
- The profile file and its history are Orvlet private state (`specs/tool-approvals.md`, "Orvlet's
  private state"): agent tools never read or write them, and sandboxed commands cannot write them.
- Writes are atomic, under a file lock, mode 0600. Each change appends the previous version to the
  history (the first change records "off, no exceptions").
- Administrator: `"restrictedProfile": { "required": true, "userExceptions": false }`. `required`
  keeps the profile on (turning it off is refused); `userExceptions: false` means no user exception
  applies (they are still shown). The packaged-app rules for the requirements file apply unchanged.

## Exceptions

- `kind` and `target`: `web` (a web domain pattern of `specs/web-domain-policy.md`, normalized;
  `example.com` covers subdomains, `*.example.com` only subdomains) for WebFetch and Browser Use;
  `connector` (an MCP server name: one of the user's servers or the built-in `node_repl`,
  `computer-use`, `apple_data`); `embed` (a domain pattern) for remote images, media and link
  previews in the app window and for user-approved CDN loads in the artifact partition.
- `reason` is required (1–300 characters) and shown in every review.
- Every exception expires: the default is 7 days, at most 90. An **expired (stale) exception is
  never applied**; it stays visible as "Expired, not applied" until removed ("Remove expired",
  `prune`). Adding the same kind and target again replaces (renews) it.
- Each exception is shown with an **Elevated risk** label and its risk sentence
  (`restrictedProfileExceptionRisk`).
- At most 100 exceptions.

## What the profile refuses (single owner per route)

| Route | Owner of the decision | Under the profile |
| --- | --- | --- |
| WebFetch (every request and each redirect hop it follows) | core `loadWebDomainPolicy` → `evaluateWebDomainPolicy` | The profile adds an exclusive layer: only hosts with a web exception; IP literals only when named. A URL carrying user information, a credential-named query parameter or a key/token-looking value is refused even on an excepted host. A cross-host redirect is returned to the model and the follow-up call is checked like any other. |
| Browser Use navigation | node_repl browser broker (same policy) | The node_repl server is not started or called without a `connector` exception for `node_repl`; with one, navigation and the page reached after any command must pass the web layer above. |
| WebSearch | core permission flow (`applyRestrictedProfilePermission`) | Refused: a search sends the query to a search service. |
| Cross-task and app control (`app_*`), RemoteExec, SandboxEnv, iOS Simulator, Android Emulator, CronCreate/Update/Delete, PluginManager | core permission flow | Refused whatever mode, rule, hook or approval allowed the call. |
| Reading other tasks: `SearchSessions`, `ReadSessionContext` naming another session, `Read` or `Grep` of a `task://` or `attachment://` reference to another session | core permission flow (`restrictedProfileCallRefusal`, given the calling session) | Refused before any prompt, also when the user's message references that task (`#sess_…`): the model is told about the reference and the read is refused. A task keeps reading its own history (`ReadSessionContext` with its own session id, including `raw-history`, and references to itself). Subagents and workflow actors are sessions of their own, so their read of the parent task is refused too; they work from the prompt they were given. A call whose calling session is unknown is refused. |
| Workflow run tools (`ListWorkflowRuns`, `GetWorkflowRun`, `ResumeWorkflowRun`, `AmendWorkflow`) | core permission flow | Refused, for this task's own runs too: these tools work on any run of the project and the call does not say whose run it is. `CreateWorkflow` still starts a run and `TaskOutput` still waits for a run this task started; a run cannot be revised or resumed while the profile is on. |
| Team tools (`TeamBoard`, `TeamChannel`, `TeamDispatch`, `TeamElect`) | core permission flow | Refused, so agent teams are off while the profile is on, a task's own team included: the team board is one per workspace identity, shared by every task of the project. |
| Computer Use tools | core permission flow | Refused unless the `computer-use` connector has an exception. |
| MCP servers (start or connect) | adapters `createTransport` and bootstrap `filterMcpServerMapByManagedRequirements` | A server without a connector exception is never started or contacted, built-in servers included. |
| MCP tool calls (agent, inspector, MCP Apps) | adapters `McpAdapterTools.callTool` | Refused for a server without a connector exception, also when it was connected before the profile was turned on. A server with an exception keeps its own (administrator-clamped) sandbox. |
| Commands (Bash, agent terminals) and plugin hooks / stdio MCP servers that follow the project sandbox | managed requirements clamp (`applyManagedSandboxRequirements`, `CommandSandboxSettingsStore.resolve`) and `assertLeavingSandboxAllowed` | Sandbox mode at most `workspace-write`, network `off` (no allowlist); leaving the sandbox is refused before it asks; where the system cannot enforce a sandbox, the command is not run. Turn grants that add network are refused. |
| Permission mode | managed requirements clamp (start, change, resume, Full access grant, tool checks) | Full access and Auto are not allowed. A running task follows the file of its start or resume, like managed requirements; the per-call refusals above apply immediately. |
| Hooks | adapters config factory | `hooks.enabled` is false for a task started while the profile is on. |
| App window embeds (remote images, media, frames, objects) | Main `installOfflineRequestFilter` on the default session (`restrictEmbeds`) | Cancelled unless the host has an embed exception, whatever the renderer asked for ("Load image" and an opened Markdown file's load-by-default preview images included); recorded as blocked in the connection log. Loopback stays reachable (the app's own development server). |
| Artifact partition CDN loads (script, stylesheet, font URLs the user approved per artifact) | Main artifact partition request filter (`decideArtifactPartitionRequest`, with the restricted embed check from `desktopNetworkPolicy.ts`) | Cancelled unless the host has an embed exception, even when the user approved that exact CDN URL for the artifact; the approval itself is kept and applies again when the profile is off. |
| Link previews | Main link preview fetcher (`isEmbedAllowed`, every hop and the image) | Refused unless the host has an embed exception. |

Input a PermissionRequest hook or an approval answer changes is judged again by the same check
(`recheckPermissionHookModifiedInput`), so an approved call cannot be rewritten into a refused one.

The renderer only labels these decisions: a remote image without an embed exception shows "Remote
image from <host> is blocked by the restricted profile" and offers no load action; the mode menu and
the command sandbox settings say "Not allowed by the restricted profile". The Host never refuses to
save the user's own sandbox settings because of the profile: it saves them, and the effective policy
stays clamped until the profile is off.

### Not covered (shown in Settings and `status`)

- The model provider the user chose still receives prompts and the files the agent reads. A model on
  this machine (or Work offline, `specs/offline-mode.md`) keeps them here.
- The user's own browsing in the built-in browser, the user's own terminal, and remote projects:
  a remote agent reads the profile file of the remote machine.
- Tasks of the same project still share its files, whiteboards and project memory. The profile
  refuses the tools that reach another task, not the folder those tasks work in.
- What Work offline lists as not covered for programs that try to get out (worker threads, system
  services) applies here too. Account connectors (`specs/account-connectors.md`) are not implemented
  on this branch; when they are, their Host service must refuse an account without a `connector`
  exception for its id.

## Interface

- **Settings → Privacy & data → Restricted profile**: the switch (disabled when the
  administrator requires the profile or the file is invalid), the routes it refuses and what it does
  not cover, the exceptions (target, kind, **Elevated risk** or **Expired, not applied**, risk
  sentence, reason, added and expiry time, Remove), "Remove expired", "Undo last change" and a form
  to add an exception (kind, target, reason, 1/7/30/90 days). Changes go through
  `ISystemService.changeRestrictedProfile` to the Host; `getRestrictedProfile` returns the view.
- **CLI** (light command, no runtime):

```
orvlet restricted-profile status [--json]
orvlet restricted-profile on | off
orvlet restricted-profile allow <web|connector|embed> <target> --reason <text> [--days <n>]
orvlet restricted-profile remove <exception id>
orvlet restricted-profile review [--json]
orvlet restricted-profile prune
orvlet restricted-profile rollback
```

- Refusals start with "Blocked by the restricted profile:" and say where to review it.

## Verification

- `tests/restricted-profile.test.ts`: file validation and fail-closed states, expiry, the
  administrator's part, merged requirements, tool, MCP, web (credential URLs, IP literals) and embed
  decisions, change/history/rollback, private-state coverage of the files.
- `apps/orvlet-cli/packages/bootstrap/test/restricted-profile.test.ts`: a real app with a scripted
  loopback model and real `sandbox-exec`, synthetic files and a dummy credential: each prohibited
  route is refused (WebFetch outside the exceptions, a credential in an excepted URL, a cross-host
  redirect, WebSearch, cross-task tools, Computer Use, an MCP server without an exception, a
  sandboxed and an unsandboxed `curl` upload, Full access) while an excepted host and connector still
  work; a provider error and instructions in fetched content do not widen anything; an outside
  server receives nothing; an expired exception is not applied; turning the profile off restores the
  user's own settings.
- Real built CLI and Electron runs: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1496/README.md`.
