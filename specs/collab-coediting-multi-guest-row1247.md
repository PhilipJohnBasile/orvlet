# Multiple guests co-editing one shared file

> Scope note: this supplements `specs/collab.md` and `specs/collab-coediting.md`; it does not move task or CRDT state into Main.

## Behavior

The host may invite up to four authenticated human guests to one live sharing session. Each invitation
code is single-use. After a guest joins, the host can explicitly create a fresh code while below the
guest limit. The sharing dialog lists connected guests and lets the host remove one guest. Sharing,
the remaining guests, and the open co-edit document continue when one guest leaves or is removed.
The existing one-file-per-session limit remains.

Each guest receives a distinct bearer token and identity. Main authenticates every HTTP request and
attaches the authenticated guest id to every co-edit message delivered to the sharing renderer. The
host's single `HostCoeditSession` and Y.Doc remain the only mutable owner of shared text. Main keeps
only the bounded opaque message relay and per-guest abort state. Host messages fan out to every guest;
guest messages go to that same host Y.Doc and are then broadcast to all peers.

## Identity and lifecycle

- An invitation code admits one guest only and is spent at join. The host presses **New code** to
  create the next short-lived code; the action is available while guests are connected and capacity
  remains. No connected guest can mint an invitation.
- The maximum is four connected guests. At capacity, joining returns a bounded `full` response and no
  token is issued.
- A token identifies one guest. Leaving or removing that guest aborts only that guest's long polls and
  rejects only that token. The co-edit document closes only when the final guest leaves, the host
  closes it, the sharing session ends, or an existing co-edit failure closes it.
- Removing a guest is scoped to the exact authenticated device id selected in the host dialog. The
  host's existing session lease and window identity checks remain authoritative.
- Guest prompts and feed entries use the authenticated guest name, never a guest-supplied identity. Prompt permission is per guest: a new guest starts disabled, and a host grant to one guest does not enable another guest.

## Relay and CRDT

- One host-owned Y.Doc continues to contain only the top-level `content` Y.Text. Yjs remains in the
  host and bundled guest clients; Main does not decode CRDT messages or retain document state.
- The bounded co-edit outbox is a broadcast log. Each guest polls with its own sequence cursor, so one
  guest consuming messages cannot consume another guest's messages. Existing overflow and stale cursor
  handling force each affected guest to resync from the host.
- Sync requests coalesced within the host's rate-limit window keep the latest vector from each guest
  and answer with the component-wise least advanced vector across guests. One answer therefore
  contains all missing content for each requesting guest.
- Awareness client ids are associated with the authenticated guest that first introduced them. A guest
  cannot rename, move, or remove another guest's awareness state. The host overwrites displayed name
  and color from the authenticated identity and still validates cursor JSON before CodeMirror draws it.
- Existing message, state, document, post-rate, poll, and session limits apply per guest or session as
  appropriate. No remote workspace identity is inferred from a local path.
- Agents continue to use the project's existing local file tools. When the file editor observes an
  agent-written disk version, its existing co-edit reload path applies the change to the host editor's
  shared Y.Text and broadcasts the resulting CRDT update. This does not make the agent a direct Yjs
  peer or qualify live concurrent agent writes over a dirty guest draft.

## Focused acceptance

1. Two and four guests join through host-issued, successive single-use codes; a fifth receives `full`
   and no token.
2. Two authenticated guest clients concurrently edit the same position and separate positions; host
   and both guests converge to the same text. A coalesced sync answer also restores the full current
   document to a guest with no history when another guest's state vector is more advanced.
3. Each guest sees host and peer changes even when another guest polls first or polls slowly; bounded
   overflow gives only stale cursors a resync response.
4. Each awareness state is labeled with its authenticated guest name. A guest cannot overwrite or
   remove another guest's displayed identity.
5. One guest leaving or being removed aborts its pending requests, revokes its token, and does not end
   sharing or the co-edit document for the remaining guests.
6. The final guest leaving closes the co-edit document and its relay state. Rejoining requires a new
   host-issued code.
7. Existing single-guest behavior, own-only host undo, size limits, stale-session refusal, and same-path
   workspace identity isolation continue to pass.
8. A fresh two-device Electron run remains a separate acceptance gate. Direct agent Yjs participation
   and dirty-draft agent merge are not claimed by this change.

## Implementation notes

- Main attaches `guestId` (the authenticated device id) to every guest message it hands the sharing
  window; the guest's `POST doc` body is strict and cannot carry it. The sharing window marks a relayed
  guest change or awareness state with `exceptGuestId`, and Main's broadcast outbox skips that entry
  only in the sender's poll (the sender already has it). A relayed change that may also carry structs
  that were waiting for missing history is sent to every guest.
- The host's `CoeditPeer` assembles chunked messages per source, so two guests' large messages cannot
  interleave into one assembly. Awareness entries are filtered before they are applied: the host's own
  client id and ids introduced by another guest are dropped. A guest holds at most four awareness ids;
  a fifth (for example after a resync) removes its oldest, and that removal goes to every guest.
- The host's own awareness id is the stable `awareness.clientID`, not `doc.clientID` (Yjs may change the
  document's client id). Every own-id comparison uses the awareness id.
- Yjs client ids of shared-text edits are owned like awareness ids. The first guest whose edit adds
  content under a client id owns it. A guest edit is refused when any struct adds clocks the host does
  not have yet under (a) the host's client id, current or earlier, or (b) a client id another guest
  owns, including a guest that left or was removed. Structs the host already has are not new content,
  so a guest's sync answer that repeats them is accepted. Without this, one guest could forge edits
  under another guest's id or the host's, taking clocks the real owner then cannot use, so that
  owner's edits would be silently dropped and replicas would diverge. A refused edit counts as a
  rejected update and is not relayed. One guest holds at most 32 client ids (each resync starts a new
  replica). Beyond that its oldest id is retired: kept unclaimable in a bounded set of 256, but no
  longer counted against the guest.
- A guest replica uses one Yjs client id for its edits and its cursor, and its cursor is visible to the
  other guests as soon as it opens the file. Cursor ids and edit ids are therefore one namespace: a
  guest cannot claim, for edits, an id another guest registered as its cursor, and cannot register a
  cursor under another guest's edit id. A guest cannot pre-claim the id of a guest who has opened but
  not typed yet.
- A refused guest update is never silent. The guest's POST was already answered (the host decides
  after Main relays it), so the sharing window asks Main to force that guest to resync
  (`resyncGuestId` on a host message, which may then carry no messages). Main answers that guest's next
  poll, and wakes its current long poll, with `resync: true`. The guest starts a fresh replica with a
  new client id and syncs again from the host. One request per refused batch; the existing sync-answer
  interval and budget bound the cost.
- When Main's state no longer lists a guest, the sharing window removes that guest's awareness states,
  waiting sync request and partial chunks (`HostCoeditSession.retainGuests`). This includes a guest that
  only ever sent pieces of a split message.
- The sync answer budget (16 MiB a minute) counts the bytes delivered: each answer's size times the
  number of guests it goes to, because Main broadcasts it to every connected guest.
- Two connected guests never share a display name: a repeated name gets a ` (2)` suffix.
- Comment and suggestion limits (30 a minute) and co-edit post buckets are per guest. The sync answer
  interval and budget remain per session, because one answer serves every waiting guest.
- The host interface lists guests with a per-guest **Can send prompts** switch and **Remove**. The
  invitation remains visible while guests are connected and below the limit. A guest prompt names its
  `guestId`, and the sharing window re-checks that guest's own grant before sending.
- When the last guest leaves or is removed, a fresh code is opened automatically, as with the single
  guest before; while other guests remain, the host presses **New code**.

## Intentionally replaced single-guest behavior

`tests/collab.test.ts` changed only where the old single-guest contract is replaced:

- The session view no longer has a session-wide `allowPrompts`; it lists `guests`, each with its own
  `allowPrompts`. `guest` remains as the earliest connected guest for single-guest callers.
- `setAllowPrompts(windowId, guestId, allow)` and the IPC request `{ guestId, allow }` replace the
  session-wide boolean; only the sharing window can grant, and only to the guest named.
- A second join with a spent code now answers 410 (no invitation) instead of 409 "a guest already
  joined"; 409 now means the session is full. The spent code is not shown again.
- `removeGuest(windowId, guestId)` removes one guest; without a guest id every guest is removed, which
  is what the single-guest suite (`tests/collab-coedit.test.ts`, unchanged) uses.

