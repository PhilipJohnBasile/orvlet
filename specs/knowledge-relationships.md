# Knowledge relationships and indexing chronology

## Behavior and owner

The existing **Inspect passages** dialog gains a **Relationships** view. It projects recorded
workspace/global collection membership, configured source roots, indexed files and ordered chunk
neighbors. Selecting a file or passage navigates the same revision-pinned inspector. No semantic
entities, inferred causality, new graph database or index owner is introduced.

The Local Host knowledge owner supplies the projection through `IKnowledgeService.inspect` with
`view: "relationships"`. Omitting the field retains existing files/chunks behavior. The existing
collection visibility, complete workspace identity, remote-session rules, secret filtering and
current-source membership checks apply before projection. Read-only inspection makes no source
reads, network calls, inference, filesystem changes or index rebuilds.

## Bounded snapshot contract

Relationships replies include the existing opaque revision and paging fields, collection scope
and its recorded workspace key, at most 50 configured source records, and at most 50 file or chunk
records per page. Each file carries its stored SHA-256 and references matching configured source
IDs. A folder root matches strict descendants; a file source matches its exact path. Overlapping
roots remain explicit edges. Source counts describe the complete authorized snapshot, while file
and chunk pages describe the displayed subset.

Selecting an indexed file returns its ordered chunk nodes with inclusive lines, optional page and
heading, and previous/next ordinal edges from stored document order. Chunk text is retrieved only
through the existing passages view. Navigating a neighbor outside the visible page requests that
ordinal under the same revision. All labels are rendered literally.

Collection snapshot completion and recorded source refreshes form the timeline. A date is shown
only when positive, representable as a JavaScript Date and backed by visible files with stored
SHA-256 values. It describes snapshot completion or source refresh, never source modification,
creation or a fabricated historical indexing run. Missing/invalid dates are omitted and counted
explicitly. Unindexed roots are counted separately. No chronology is invented from filesystem
mtime, collection creation time or current time.

Every response is runtime-validated. The owner checks the collection definition and completed
index identity after asynchronous loads; replacement/removal returns `stale` before projection.
The UI reuses the inspector's request epochs, revision fencing, collection change invalidation and
explicit refresh. Refresh preserves the chosen view and starts no indexing. No migration is needed.

Example: `inspect({ workspace: { workspacePath: "/project", workspaceIdentity: "project:a" },
collectionId: "kc_12345678", view: "relationships", offset: 0 })` returns source/file membership
and timeline for that authorized collection. Selecting a file carries the returned revision;
switching to passages exposes its indexed text under the same owner checks.

## Verification

Require real persisted-index projection, restart parity, pagination and cross-page neighbor order;
overlapping/file/folder roots; current-source removal; wrong identity/remote project refusal and
authorized global access; missing/invalid chronology; literal labels and excluded vector/private
data; stale definition/index replacement; and rendered view switching, timeline, source/file/
passage navigation, paging and event invalidation. Report rendered DOM and real Electron acceptance
separately. The reference is an independently implemented projection, not copied AGPL studio code.

## Executed qualification (2026-09-30)

Four persisted-owner projection tests passed alongside six existing inspection tests, the hook
stale-response test and actual rendered KnowledgeSection test. `node scripts/verify-knowledge-inspector.mjs`
passed in an isolated real Electron instance over 24 indexed files: root/file/passage relationships,
recorded timeline, cross-page neighbor navigation, stale graph invalidation, refresh, persisted
owner restart and source removal. Validated fixture IPC used the real knowledge service and store;
source hashes stayed unchanged. Installed/signed app and production Host/remote transport were not
run by this fixture. See `docs/parity-v150-verification.md` for exact commands and limits.
