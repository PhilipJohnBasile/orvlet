# Shared artifacts for paired devices (row 1364)

Builds on remote control (`specs/remote-control.md`) and the artifact version store
(`specs/artifacts.md`). There is no account, no public link, no hosted page and no vendor service: the
user's own Mac serves the bytes of artifact versions the user chose, over the remote-control listener
the user turned on, to the paired devices the user chose.

## What the owner chooses

- In the artifact pane, **Share with paired devices…** (desktop, local and remote projects) opens
  **Share artifact**: the artifact's title and the version being shown (time and the first 8
  characters of its hash), the paired devices as checkboxes (none checked for a new share), and the
  access: **View** or **View and suggest changes** (offered for Markdown and Mermaid artifacts only;
  HTML and SVG are view only). **Share** stores the share; for an existing share the dialog shows the
  current choices with **Update** and **Stop sharing**. The button is disabled with "Turn on remote
  control and pair a device first." until at least one device is paired.
- A share names exactly one artifact **version** (its content hash): the bytes the owner looked at.
  Sharing a newer version is a new explicit **Update** from the pane showing that version (or an
  approved suggestion, below). Nothing follows the latest file automatically.
- Settings → Remote control → **Shared artifacts** lists every share (title, project, version, access,
  devices) with **Stop sharing**. Revoking a device also removes it from every share; a share left
  without devices is removed.
- At most 50 shares. Only Markdown, Mermaid, HTML and SVG artifacts of at most 256 KiB can be shared;
  an artifact's other files (images, referenced assets) are never sent.

## Ownership

```text
device ── HTTPS ──> Main (listener, device tokens, share grants, suggestion status)
                    │ relays checked reads and suggestions; owns no artifact or file state
                    ▼
     window renderer (RemoteControlHost) ── workspace services ──> host that owns the workspace
                                                                    (IArtifactService, file service)
```

- **Main** owns the share grants (the device registry already lives there): they are stored inside
  the sealed part of `remote-control.json` (`artifactShares`, absent in older files and then empty),
  written through the controller's serialized operations like every other protected change. Main
  holds a suggestion's status in memory only. It never reads a workspace or an artifact store.
- A share is keyed by its **scope**: the workspace key (`workspaceIdentity?.trim() ||
  workspacePath`), the remote flag, the task id and the artifact id. A path alone never matches a
  remote identity, and a project with the same path under another workspace identity is a different
  scope.
- **The window** that has the share's workspace open (it reports its open workspaces with its task
  list; the frontmost such window is asked) reads and writes through that workspace's own services
  (`useWorkspaceServices`), so a remote project's artifact is read on its remote host. The window
  checks again before answering: the artifact belongs to the task, the version hash is exactly the
  share's, and its entry file is text within the size limit.
- The Local Host, the agent runtime and the artifact store are unchanged; no protocol field is added
  to the agent.

## Device API

All under `https://<address>:<port>/api/v1/`, bearer token, the same request checks as the rest of the
API (exact Host, same origin, JSON bodies of at most 16 KiB, rate limits).

| Method and path | Purpose |
| --- | --- |
| `GET artifacts` | `{ artifacts: [{ id, title, kind, version, access, sharedAt }] }`: the shares that name this device, nothing else |
| `GET artifacts/<id>` | `{ id, title, kind, version, access, text, suggestions: [{ id, status, at, message? }] }`; 404 "Not shared." for any share that does not name this device (the same answer as for an unknown id); 404 "This artifact is not open on your Mac." when no window has its project open |
| `POST artifacts/<id>/suggestions` | `{ baseVersion, text }` (text ≤ 12,000 characters): 403 for a view-only share, 409 "The artifact changed on your Mac. Reload it before suggesting a change." when `baseVersion` is not the share's version; otherwise `{ outcome: "pending", suggestionId }` |

Only the entry file's text of the shared version is sent: no path, no other file, no task title, no
conversation, no tool output, no credential. The phone page shows the text as plain text (never as
HTML or a script) and, for a suggest share, an editable copy with **Suggest change**.

## Suggestions keep the owner's approval

- A suggestion is relayed to the window, which shows **Suggested change** on the Mac: the device name,
  the artifact title, and the current and suggested text. Nothing is written until the owner presses
  **Apply**; **Discard** answers `discarded`. The dialog stays until the owner answers; a suggestion
  waits at most 30 minutes, then it is `expired`.
- On **Apply** the window reads the artifact's latest version again. When it is not the suggestion's
  base version (the file changed on the Mac, or another suggestion was applied first), nothing is
  written and the answer is `stale`. Otherwise it writes the entry file through the workspace's file
  service, captures a new version through `IArtifactService.captureVersion`, and answers `applied`
  with the new hash; Main moves the share to that version (the owner approved exactly those bytes).
- Suggestions are attributed in the activity log (device, `suggest`, artifact title, outcome) like
  other remote actions; their text is never logged.
- An agent's own edits to the same file still go through the normal tool approvals; a device has no
  path to the agent from here.

## Revocation, shutdown and restart

- **Stop sharing**, revoking the device, or the device signing out removes access at once: the next
  request is 404 (or 401 for a removed device). Nothing local is deleted: the artifact, its versions
  and the file stay exactly as they are.
- Turning remote control off or quitting fails every waiting read and suggestion. The share grants
  persist; pending suggestions do not (they are never replayed after a restart). After a restart a
  device can read a share again once remote control is on and a window has the project open; no
  account, site, link or command is created by the restart.

## Verification

- `tests/remote-control-artifact-shares.row1364.test.ts`: the store keeps shares sealed and reads
  older files as none; per-device listing; unshared, foreign-device and same-path foreign-identity
  scopes are 404 before anything is relayed; reads are relayed only to a window that reports the
  workspace; view-only shares refuse suggestions; a stale base is 409; applied suggestions move the
  version; revocation of the share or the device closes access; a restart keeps the grants and drops
  pending suggestions.
- `tests/fixtures/remote-control-artifact-shares-real-app.row1364.mjs` (real source desktop,
  isolated home, mock keychain, loopback listener, a scripted model that writes the artifacts, a
  pinned HTTPS device client): the owner shares one of two artifacts with one of two paired devices
  through the pane; the device reads exactly the reviewed bytes; the other artifact and the other
  device get 404; a suggestion waits for **Apply** on the Mac and creates a new version; a suggestion
  against a version the Mac changed is `stale`; Stop sharing closes access with the file and its
  versions intact; after a restart the share is listed in Settings and readable again, and no
  suggestion is replayed.
