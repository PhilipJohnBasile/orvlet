# Co-editing a file in a shared session (CRDT)

> Status: implemented on top of live session sharing (`specs/collab.md`). Uses Yjs (`yjs` 13.6.30),
> `y-protocols` 1.0.7 and `y-codemirror.next` 0.3.6 (all MIT, with their `lib0` 0.2.117 dependency),
> bundled locally; nothing is loaded from a CDN.

## Goal

While a task is shared with a guest (`/collab`), the host can open one file of that task's project
for **co-editing**: the host (in Orvlet's file editor) and the guest (in their browser) type in the
same text at the same time, see each other's cursor and selection, and their concurrent edits merge
without conflicts or lost keystrokes. The merge is done by a CRDT (Yjs): both sides keep a replica of
the document and exchange Yjs updates, so edits made while the other side's updates are still on the
way combine the same way on both sides. Edits the agent makes to the file on disk reach the shared
text when the host's editor loads them (below). The guest never saves, opens other files or sees
anything the sharing session does not already show.

Scope: one shared file per sharing session. Several guests (up to four) are specified in
`specs/collab-coediting-multi-guest-row1247.md`; everything here applies to each guest. Not in scope:
several files, voice, and agents typing into the shared text directly (the agent works on
disk through its tools, as in any task).

## Ownership and event order

```
host renderer (the window that shares the task): CollabCoeditHost
  owns: the Y.Doc of the shared file (Y.Text "content") and its Awareness; the file editor's view
        is bound to it with y-codemirror.next (yCollab), so the editor, the draft store and the
        Y.Text stay one text
    │ platform.sendCollabDocMessages({ sessionId, docId, messages })  (IPC, validated in Main)
    ▼
Main: CollabController (no Yjs, no document state): relays opaque y-protocols messages
  ├─ guest → host: POST /api/v1/doc → IPC CollabDocFromGuest to the sharing window
  └─ host → guest: a bounded outbox with sequence numbers; GET /api/v1/doc?after=<seq> (long-poll)
    ▼
guest browser: /coedit page (coedit.js, the bundled guest client): its own Y.Doc replica bound to a
               textarea; sends its updates and awareness with POST /api/v1/doc
```

- **Messages** are y-protocols messages framed like y-websocket: a varint type (0 sync, 1 awareness,
  2 chunk) followed by the payload (sync step 1, sync step 2 or update; an awareness update; a piece of
  a larger message), base64 in JSON. `packages/shared/src/collab-coedit-peer.ts` (`CoeditPeer`) is the
  one implementation used by the host and the guest: it answers sync step 1 with step 2 (computed
  against the other side's state vector, so only what that side lacks), applies step 2 and updates
  with the remote origin, sends every local update and awareness change, and never echoes a remote
  update back.
- **Chunks.** A message longer than 192 KiB is sent as type 2 pieces `{ id, index, count, bytes }` of
  at most 192 KiB each (so every relayed message stays under Main's 256 KiB limit, and a guest post
  under 1 MiB). The receiver keeps one message being reassembled at a time; a piece of another id,
  out of order, or a total over the document cap drops it. A chunked sync step 2 is how a document
  larger than one message reaches the other side.
- **Only the shared text.** Before applying a sync step 2 or update from the other side, the peer
  decodes it (`Y.decodeUpdate`) and refuses it unless every item's parent is the top-level `content`
  text itself (no other top-level types, no map keys, no nested types); a refused update is not
  applied. After applying, the whole encoded document (`Y.encodeStateAsUpdate`) must stay within 4 MiB
  (the document cap; 1,000,000 characters of text plus Yjs overhead fit easily); the host ends
  co-editing with "The shared file grew too large." when either limit is passed.
- **Start.** The host presses **Co-edit** in the file editor's toolbar (shown only in the window that
  shares a task, for a local file of the shared task's project). The editor refuses a file whose path
  is a secret file (`isSecretFilePath`), asks the Local Host to check it (`checkEditFlowPaths`: its
  real path inside the project's real root, no secret name on the path or real path, no hard links, a
  regular file) and refuses a draft over 256 KiB. Only after that check the editor's text is taken
  (with the editor's document version); Main opens the document (`{ docId, name }` where `name` is the
  file's base name, never its path), and the Host check runs once more. If the editor's text or the
  file's version on disk changed while these requests ran (the host typed, or the file was reloaded),
  co-editing does not start: "The file changed while co-editing was starting. Try again." Main clears
  the outbox and tells the guest page (the task view gains `doc: { docId, name }`).
- **Start cancellation.** The editor owns an abortable start attempt. Closing the editor, stopping,
  or starting another file invalidates that attempt. Every asynchronous admission step checks the
  attempt before publishing. A late successful Main open is explicitly closed; it cannot revive a
  stopped Y.Doc. The window store clears a starting session only when its identity matches.
- **Sync.** The guest's client sends sync step 1 and its awareness; the host answers with sync step 2
  (what the guest lacks, by its state vector) and its own step 1; from then on each side sends its
  updates as they happen.
- **No amplification.** The host answers a sync step 1 at most once every 3 seconds: a step 1 that
  arrives sooner is answered once when the 3 seconds are over, computed from the latest state vector
  received (several step 1 in the window get one answer). Every byte the host sends in answer to the
  guest's sync step 1 counts against a budget of 16 MiB per minute; past it, answers wait for the next
  minute and the host's status row says "The guest is asking for the file too often." Ordinary
  updates are not limited (they are the host's own typing).
- **Draft.** Guest edits arrive in the host's editor as ordinary document changes, so the draft
  store (the single owner of the unsaved text) follows them and the tab shows "Edited". Only the host
  saves, with the usual version check. Undo in the host's editor (⌘Z / ⇧⌘Z) undoes only the host's own
  edits (a Yjs undo manager bound to the host's origin).
- **Disk changes.** When the host's editor loads a new version of the file from disk while
  co-editing (Reload, or the automatic reload of a clean draft after the agent changed the file), the
  file is checked again (`checkEditFlowPaths`; a refused file ends co-editing with "This file can no
  longer be co-edited."), and the difference is applied to the editor as one change instead of
  replacing the editor's state, so it flows into the Y.Text and reaches the guest merged with anything
  the guest typed meanwhile.
- **Who wrote what.** The host session remembers whether any change to the shared text came from the
  guest (a transaction with the remote origin that changed `content`). While that is so, and after
  co-editing ends until the file is saved, a save of the file is recorded by the edit flow as a file
  with guest edits (`specs/editor-edit-flow.md`, "Guest edits are not the host's edits"): guest text
  never reaches the agent as the host's own edit and never starts an automatic synthesis. The mark is
  per file, not per line: a file with any guest edit counts as a whole.
- **End.** Co-editing ends when the host presses **Stop co-editing**, closes that file's editor,
  starts co-editing another file, when sharing ends or the guest is removed or leaves, or when the
  shared text grows beyond 1,000,000 characters ("The shared file grew too large."). Main then closes
  the document (`doc: null` in the task view, `ended` on the doc long-poll) and drops the outbox. The
  host's editor keeps the text as it was (the host decides whether to save); the guest page shows
  "The host stopped co-editing."
- **A message Main refuses** (too large, not valid) ends co-editing for both sides with "A co-editing
  message could not be delivered, so co-editing stopped." instead of letting the two sides drift
  apart: Main closes the document with that reason, the host's editor and the guest page show it. A
  guest post that Main answers 400 or 413 ends the guest's side with the same notice.

## Main (relay only)

- `openDoc(windowId, { sessionId, docId, name })`, `closeDoc(windowId, { sessionId, docId, reason? })`,
  `docToGuest(windowId, { sessionId, docId, messages })` are accepted only from the sharing window for
  the current session and doc; everything else is ignored.
- Outbox: at most 2,000 messages and 8 MiB. When a new message does not fit, the outbox is cleared
  and marked `resync`: the guest's next poll gets `resync: true`, discards its replica and starts
  again with sync step 1 (the host answers with the whole document). A poll with a sequence number
  newer than Main's gets `resync: true` as well.
- `GET /api/v1/doc?after=<seq>` (guest token): `{ doc: { docId, name } | null, seq, messages: string[],
  resync: boolean, ended: string | null }`, waiting up to 25 s for something newer than `after`; at
  most 64 messages per answer.
- `POST /api/v1/doc` (guest token): `{ docId, messages: string[1–32] }`, each message base64 of at most
  256 KiB, the body at most 1 MiB (the other guest routes keep 16 KiB). 409 when no document is open or
  `docId` is not the open one; at most 20 posts per second (a token bucket of its own, separate from
  the comment limit); the messages go to the sharing window unchanged (`CollabDocFromGuest`). Main
  never decodes them.
- Every doc action is logged with its outcome and sizes only, never content.

## Host checks on guest messages (`CollabCoeditHost`)

- A message that does not decode is dropped (and counted in the log). Only the `content` text is read;
  other shared types a guest might create are ignored and never shown or saved.
- After each guest message the host checks the text length (limit above).
- Awareness: the host overwrites the `user` of every remote awareness state with the session's guest
  name (from Main's state) and the guest color before the editor draws it, so a guest cannot appear
  as the host or as someone else. It keeps only `user` and `cursor`, and `cursor` only when it is
  `{ anchor, head }` of Yjs relative-position JSON (`type` and `item` either null or `{ client, clock }`
  with non-negative integers, `tname` a string of at most 256 characters or null, `assoc` an integer);
  any other shape is removed before the editor draws it.

## Guest page `/coedit`

Served by Main from the sharing listener with the same headers and content security policy as the
guest page (`script-src 'self'`). `coedit.js` is built from `packages/desktop/src/renderer/collab-guest/`
(Yjs and y-protocols bundled, license notices kept) into `out/collab-guest/coedit.global.js`, and Main
reads that file when a listener starts. The bundle begins with the MIT license texts of the packages it
contains (yjs, lib0, y-protocols and isomorphic.js, added by the build), and Main also serves them as
`/coedit-licenses.txt`, linked from the page as "Licenses". The page uses the guest token from session
storage. It shows
the file name, a textarea bound to the replica (typing becomes Y.Text inserts and deletes of the
changed range; remote changes keep the guest's cursor through Yjs relative positions), who is here
("Host is on line 12"), and the ended state. The task page shows **Open the shared file (<name>)**
while a document is open.

## The guest's browser and the certificate

The sharing listener uses a self-signed certificate made for the session. A guest's browser does not
know it, shows a warning ("Your connection is not private" or similar) and does not check the
fingerprint Orvlet shows: the `#fp=` in the invitation URL is only for clients that pin it (the tests'
client does). The only protection against someone else on the network answering at that address is
the guest comparing the fingerprint in the browser's certificate details with the one the host reads
out. The Share dialog says so next to the fingerprint: "The guest's browser will warn that this
certificate is not trusted and does not check it for them. Before continuing, the guest should compare
the certificate fingerprint in the browser's certificate details with this one."

## Verification

- `tests/collab-coedit-limits.test.ts`: the reviewer's repros as tests: a 600,000-character
  document syncs through Main in chunks; a guest filling another shared type is refused and the host
  document stays small; 32 tiny sync step 1 messages cause one answer of what the guest lacks (no
  amplification, the budget); malformed `cursor` fields are removed; authorship marks only
  guest-changed files; the start race refuses when the editor changes during start.
- `tests/collab-coedit.test.ts`: two in-process peers through the real `CollabController` and HTTPS
  listener on `127.0.0.1` (the host peer attached like the sharing window, the guest client module
  over HTTPS): a guest page opened before anything is shared waits on the long-poll instead of
  polling in a loop, initial sync, concurrent edits at the same position and in different places converge
  on both sides, awareness shows the guest's real name however the guest labels itself, a message for
  a closed or other document is refused (409), oversized bodies (413), resync after the outbox
  overflows, the guest sees `ended` when the host stops, and nothing about the document is kept after
  the session ends.
- `packages/ui/test/collabCoedit.test.ts` (jsdom, real CodeMirror and y-codemirror.next): the host's
  editor bound to the peer, a guest update changes the editor and the draft callback, host typing
  produces an update, undo only undoes the host's edits, a disk reload applies as a change, the
  secret-file refusal, the size limit.
- Real app: the isolated Electron run shares a task on This Mac only, opens a file for co-editing, a
  scripted guest (the guest client module) types while the host types, both end with the same text.

Reload rechecks match both the file path and workspace key before they may stop a session;
an editor at the same path in another workspace cannot affect that session.

## Guest provenance during save admission (row 1247)

The window's existing coedit store remains the single owner of pending guest provenance. A mark
belongs to `(workspaceIdentity?.trim() || workspacePath, absolutePath)`, encoded as a tuple, rather
than to a filesystem path alone. A new guest-writing session replaces that file's opaque in-memory
token; there is no persistence or migration. `useFileCoedit` marks the workspace it admitted.

FileEditor captures the current token alongside its text snapshot before awaiting the disk write, and includes `guest: true` only for its
workspace/file mark. It acknowledges exactly that token only when `recordCheckedEdit` accepts the
Host path check. A refused or failed check, a newer guest token, or active co-editing of that same
workspace/file retains the mark. A different workspace's active session or acknowledgement cannot
retain, clear, or transfer this file's provenance merely because the paths match. Existing guest
exclusion/explicit inclusion in Edit Flow continues to apply.

Focused tests use actual HostCoeditSession/Yjs guest updates and the actual edit-flow admission/store
path to verify separate identities, refused admission, stale acknowledgement and active-session
retention. Broad multiplayer and fresh two-device acceptance remain separate gates.
