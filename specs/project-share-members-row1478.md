# Member-scoped shared projects (row 1478)

> Builds on the live-sharing transport (`specs/collab.md`) and the group conversation rules
> (`specs/collab-group-conversation-row1477.md`). Main owns no task or file state; the window that
> shares the project holds the only conversation leases and performs every read and write through
> its Local Host.

## Why this shape

The comparator shares a project (instructions, files, conversations) with signed-in members who get
read, chat or edit roles, can branch conversations asynchronously, and work inside a project-only
knowledge boundary. Orvlet runs no accounts or hosted sharing service (`specs/standalone-desktop.md`),
so the Mac that owns the local project shares a **scope** it chose with **members** on the user's own
network. A member is admitted by a single-use code bound to the pinned certificate fingerprint; there
are no accounts and nothing is stored after sharing ends. The value kept: selected instructions,
files and conversations, three roles, branching, and a boundary that keeps everything else on the
Mac (other tasks, other projects, private memory) out of reach.

## Starting

- Command palette → **Share this project…** (desktop, local projects only). It opens **Share
  project** for the active project, keyed by `workspaceIdentity?.trim() || workspacePath`.
- Before sharing the host chooses the scope:
  - **Conversations**: up to 8 of the project's tasks (from the project's task index), checked one
    by one; none is preselected except the task open in the window.
  - **Files**: up to 20 project-relative paths (POSIX, no `..`, not absolute, no backslash).
  - **Project instructions and pinned knowledge** (switch): adds `AGENTS.md` and the project's pinned
    knowledge files (`specs/project-knowledge.md`) as files of kind `instructions` / `knowledge`.
  - The address (This Mac only, Local network or Tailscale, as for `/collab`) and port (default
    47833).
- **Start sharing** starts one listener, creates the invitation
  (`https://<address>:<port>/#fp=<fingerprint>&code=<code>`) and shows it. One project share at a
  time for the whole app; it is independent of `/collab`.
- Sharing ends on **Stop sharing**, when the sharing window closes or reloads, after 8 hours, when
  the address disappears, or when Orvlet quits. Certificate, key, codes and tokens live only in Main's
  memory.

## Members and roles

At most four members, each admitted by its own single-use code (**New code** for the next one).

| Role | Read shared conversations, files, instructions | Message a shared conversation (asks the AI) and branch it | Edit shared files and `AGENTS.md` |
| --- | --- | --- | --- |
| Read (default) | yes | no (403) | no (403) |
| Chat | yes | yes | no (403) |
| Edit | yes | yes | yes |

- The host changes a role or removes a member in the dialog; it applies from the next request and
  wakes the member's long poll. **Remove** revokes the token at once and ends its open requests.

## Scope boundary

- Main holds the scope (task ids, file paths) and the branch owners. Every member request that names a
  task or file outside what that member may see answers **404 "Not shared."**, the same answer as for
  an id that does not exist, before anything is relayed to the window. Members cannot list the
  project's other tasks, other projects, the project folder or the host's settings: there is no route
  for them.
- The sharing window checks again before acting: the task id must be in the scope it holds and
  belong to the shared workspace key; the file path must be one of the scope's paths, and the read or
  write uses `fileService.readWorkspaceTextFile` / `writeWorkspaceTextFile` with the project root as
  `workspaceRoot`, which refuses symbolic-link escapes (`specs/file-editor.md`).
- Conversations are shown through the redacted projection of `/collab` (no reasoning, tool output,
  attachments, model, mode, costs or paths; credentials and home paths redacted).

## Chat and branching

- **Message** (Chat, Edit): `{ taskId, text }` becomes one prompt through the same check as a
  contributor's `@AI` message (`decideCollabPrompt`: settled task, not Edit automatically or Full
  access, no pending request, the task's memory off, wrapped as untrusted text with the member's name,
  turn-scoped `toolDisallowlist` of the private-memory tools). Answer `{ outcome, message? }`.
- **Branch** (Chat, Edit): `{ taskId }` forks the shared conversation at its last completed answer
  (the existing `forkAssistant` command) into a new task of the same project. The branch belongs to
  that member: it is added to that member's scope only (and shown to the host), listed with
  `branchOf`, and its memory is turned off at once (`setTaskMemory { enabled: false }`), because a
  fork starts with memory as Settings has it. Members then message their branch asynchronously while
  the original continues. At most 4 branches per member.

## Files and instructions

- `GET file?path=` returns `{ path, kind, content, sha256 }` for a shared text file (2 MiB limit of the
  file editor). Missing, binary or too large files answer 404/415/413 with the file editor's words.
- `POST file { path, content, expectedSha256 }` (Edit only) saves when the file still has that hash:
  `{ status: "saved", sha256 }`, `{ status: "conflict", sha256 | null }` (the member reloads), or
  `{ status: "refused", message }`. At most 256 KiB per write for `AGENTS.md`, 1 MiB otherwise.

## Member page

`/` of the listener serves a static member page (HTML, CSS and a dependency-free script, the same
strict content security policy and stylesheet as the `/collab` guest page; the code is read from the
invitation's `#code=` fragment). It joins, lists the shared conversations (a member's own branches
marked "Your branch"), shows a conversation live, offers **Send** and **Branch** to Chat and Edit
members, and opens shared files read-only, or editable with **Save** for Edit members. A browser cannot
pin the certificate; the page tells the member to compare the fingerprint the host shows. A pinned
client (Main's `pinnedRequest`, `collabPeerClient.ts`) verifies it before sending the code.

**Roles and budgets** is an on-demand panel on the member page. It shows the bound person's
effective roles, remaining token budgets and role requests. The member can request a workspace or
group role, approve or reject requests the policy owner lists for them, or withdraw their own
pending request. The browser sends the request ID and action only. Main checks the live membership
and binding, and the sharing window rechecks both before calling the Local Host policy owner.
That owner alone authorizes, audits and changes the request. The panel displays the returned
policy view after success and allows manual refresh. Ending the share clears the panel and
ignores in-flight answers. An opaque binding revision in the member projection clears old
policy details when the host changes the binding. Main checks the revision again before
returning a policy answer.

## Project-only knowledge boundary

A member works inside the shared project only:

- Every turn a member starts runs in a shared task (or the member's branch) of this project, so it
  reads this project's `AGENTS.md` and pinned knowledge and nothing from other projects.
- The host's private context stays out: the turn is refused while the task's memory is on, and the
  private-memory tools (`MemoryRecall`, `MemoryReflect`, `MemoryRetain`, `MemoryEdit`,
  `SearchSessions`, `BrowserMemorySearch`, `ChronicleSearch`) are disallowed for that turn.
- Members never receive another project's tasks or files: the scope is bound to one workspace key,
  and a same-path remote workspace is a different key.

## Ownership and event order

```text
member ── HTTPS ──> Main ProjectShareController (listener, pairing, members, roles, scope, branch
                    owners, latest projections; no task or file state)
   GET view / task                                 → answered from Main's state
   message / branch / file read / file write       → scope + role check in Main → request (requestId)
                                                   → sharing window: scope re-check → Local Host
                                                     (sendText / forkAssistant+setTaskMemory /
                                                      readWorkspaceTextFile / writeWorkspaceTextFile)
                                                   → result (requestId) → member's answer
```

- One owner per piece of state: Main owns membership and scope; the sharing window owns the leases
  and the decisions to act; the Local Host owns tasks and files.
- Idempotency: each relayed request has a fresh `requestId`; a result for an unknown id is ignored;
  nothing is retried; a window that does not answer within 20 s answers `failed`.
- A role change between Main's check and the window's action is covered by the window re-checking the
  member's role from the state Main last sent.

## Failure semantics

- The listener cannot start: the dialog shows why; nothing listens. The window closes or reloads:
  sharing ends. A scoped task can no longer be read: it is shown as unavailable; others continue.

## Verification

- `tests/project-share-members-row1478.test.ts`, two pinned loopback member clients: pinning, roles
  (read/chat/edit refusals and grants, role change wakes the long poll, removal), scope (unshared or
  unknown task and file ids answer 404 without a relay, a branch is visible only to its owner),
  message and branch relays carry the member identity, file read/write with conflict, leave.
- `packages/ui/test/projectShare.row1478.test.ts`: the window's re-check (scope, workspace key,
  path normalization), the branch decision and the knowledge boundary (memory on refused, denylist).
- Real app (`node --import tsx scripts/verify-project-share-members.mjs`, isolated profile, scripted
  loopback model, This Mac only): **Share this project…**, the open conversation preselected, one file
  and AGENTS.md shared, two pinned members join, roles set in the dialog, unshared paths and tasks 404,
  a real file write on disk with a stale-write conflict, a chat member's message runs one real turn
  without private-memory tools, a real branch that only its owner sees and continues, removal.
- Not claimed: a real two-Mac LAN run, or driving the browser member page in a browser.
