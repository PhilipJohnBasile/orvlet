# Header archive Undo and task context card data (rows 1588, 1589)

Implements the already-specified behavior in `specs/workbench-discovery-ui.md`
("archive Undo … apply"; "real change totals … derived from the authoritative
task/conversation projection or existing service queries. Loading, missing and
failed data remain distinguishable from an empty successful result"). The
wave-4 real-app fixtures proved three gaps; this change closes them without
new stores.

## Row 1588 — header Archive offers Undo

`WorkspaceHeaderSections` keeps its explicit confirmation and cache/session
cleanup. `archiveTaskFromHeader` runs the archive through the task's own
workspace service, updates the header caches from the returned task metadata,
and then calls the sidebar owner's `afterArchived` with the archived task,
workspace identity, and remote session. That single owner records the
closed-task stack entry and shows the Undo toast whose inverse is
`unarchiveTaskTarget`. A failed archive is logged, reported to the user, and
never updates caches or offers Undo.

## Row 1589a — change totals from the conversation projection

Root cause: nobody writes `OrvletTaskMeta.changeSummary` (the services and UI
`buildTaskChangeSummary` helpers have no production caller), so a card reading
only task meta always shows "No recorded task changes". The authoritative
recorded changes already exist in the v4 conversation projection:
`turnHeader.fileChanges` per turn plus the `v4/conversation/fileChanges`
query (`transport.fileChanges`) returning per-file items.

The context card therefore derives its Changes section from the projection it
already subscribes to: collect turn headers with recorded file changes, fetch
their file items through the existing transport query, aggregate by path
(reverted turns excluded), and show file count, +added/−removed totals and
the first file paths (workspace-relative). If per-file details do not settle,
the recorded header totals remain the fallback; they are never presented as
an empty success. A persisted meta `changeSummary`, when present, remains the
fallback for turns outside the loaded window and for file paths when the
projection has only unitemized totals.

A remote task's outputs are still read from the Host that owns its workspace:
the desktop remote workspace service collection registers
`ITaskOutputService` from the remote connection alongside the existing
walkthrough and replay registrations.

## Row 1589b — attach a source to the next message

Each source tile gains an "Attach <file> to next message" action next to the
existing preview. It dispatches the existing scoped workbench-action channel
with a new validated `attach-source` action carrying the source's
`AttachmentRef`. The mounted composer handles it through
`useComposerAttachments` by appending a ready session-owned attachment chip
(deduplicated by ref, capped by the existing attachment limit); nothing is
sent until the user sends, and the send carries the ref through the normal
`prepareForSend` path. The section-level "Add source attachment" file picker
is unchanged. Read-only tasks disable the action with the existing reason.

## Row 1589c — workspace unavailable state

While the card is open it probes the workspace folder through the existing
workspace-scoped `fileService.stat` (the existence batch only reports regular
files, so it cannot probe a directory). A failed probe marks the card
unavailable: an alert banner states the
workspace is unavailable and shown data may be out of date, and the Changes
section reports unavailability instead of the empty-success text. Cached
sections are never presented as healthy when the workspace is gone.

## Verification

Unit tests cover the header archive path and its failure case, path-only tab
identity resolution, the aggregation model, the tile action, workbench-action
validation, the popover states, and the remote service route registration.
The real-app fixtures `task-header-actions-real-app.row1588.mjs`,
`task-header-actions-real-app.row1588-remote.mjs` (remote menu routing, an
accepted follow-up send on the existing remote task, and header Archive with
Undo restoring the same remote task), `task-context-card-real-app.row1589.mjs`
and `task-context-card-real-app.row1589-remote.mjs` (same-path local/remote
cards stay independent; the remote card's totals and sources come from the
remote owner) run through the app lane.
