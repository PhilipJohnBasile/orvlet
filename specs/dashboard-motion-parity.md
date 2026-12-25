# Dashboard and motion artifacts

## Status and scope

Planned requirements from the October 8, 2026 Claude Dashboards and Motion review.
This specification records the intended Orvlet behavior; it does not declare the
features implemented. The source comparison and unrun acceptance cases are in
`docs/parity-workstreams/receipts/claude-dashboards-motion-2026-10-08/`.

Reuse existing stable ledger rows for dashboards (1482), artifact sharing (1364),
element feedback (1490), administration (1509), and presentation fidelity (1527).
The new distinct requirements are code-authored animation (1574), reusable design
systems and import (1575), artifact encryption (1576), and direct editable Google
Docs/Slides export (1577). Research intake grants no acceptance credit.

## Product behavior

A user can ask for a dashboard or animation in an ordinary task or start one from
the existing artifact/template surfaces. The artifact stays beside the conversation
and remains editable after reopening. Creation uses the selected local model or an
explicitly selected external provider. Opening an artifact never silently submits
data to a provider or connector. Unsupported model output produces a repairable
draft error, not a fabricated chart, export or success message.

Keep the interface compact. Show the content first, with contextual Edit, Data,
Comments, Preview and Export controls. Query details, export settings and permission
details belong in disclosures or panels. Use existing components, semantic
typography, keyboard focus and reduced-motion preferences from `DESIGN.md`.

### Dashboards

- Begin with selected local CSV data and a bounded, trusted query path. Extend to
  explicitly configured warehouses and connected apps through their actual adapters.
  Configuring a connection or rendering a static chart does not satisfy execution.
- Preserve each chart's stable ID, source identity and version/hash, schema, metric
  definition, query, query parameters, result version and last successful refresh.
  Users can inspect the query and request an explanation or scoped correction.
- Distinguish loading, current, stale, failed and permission-denied results. A failed
  refresh retains the last successful result only for an authorized reader, clearly
  marked stale; it never advances the success timestamp. An old asynchronous result
  cannot overwrite a newer query or another workspace's chart.
- Conversational changes to filters or grouping preserve unaffected chart identity
  and local interaction. Verify computed totals against known data independently of
  the generating model. Generated SQL is untrusted input to a restricted executor.
- Refresh is explicit initially. Any later schedule requires visible configuration,
  cancellation and the existing automation owner. No background retry or network
  query follows merely from reopening a dashboard.
- A shared live dashboard uses the viewer's own authorized data connection. It must
  not expose the creator's credentials or privileged cached results. A deliberately
  exported static snapshot is a separate, reviewed transfer of its actual contents.

### Editable motion

- Create timed scenes containing text, charts, shapes and contained images. This is
  an editable animation document; a video-generation model is optional separate
  media creation work. Existing skeletal animation and static SVG exports do not
  satisfy this requirement.
- Maintain stable scene/element IDs, bounded timing, asset hashes and versioned
  source. Local edits to a word, number, style or scene duration preserve unaffected
  objects. Validate model-authored changes against the selected version before
  applying them. A stale target requires a visible rebase or reselection.
- A dashboard-to-animation operation captures the selected chart, query and result
  version together. Later data refreshes do not silently rewrite a saved animation.
- Provide play, pause, restart, scrub, scene selection and relevant audio controls.
  Export frame rendering uses a deterministic document time, independent of preview
  wall-clock playback. A mute control does not imply audio generation support.
- Export the exact selected document version as an actual MP4 through a bounded
  platform encoder job. Validate duration, dimensions, frame order and audio timing
  when audio is present. Reopen the exported file and retain editable source.
  Cancellation stops the real encoder and releases owned resources. Save atomically
  without replacing an unrelated destination; clean up only job-owned temporary data.
- Preview and export must disclose unsupported effects or missing assets instead of
  silently flattening, skipping or claiming preservation. Limits are explicit; the
  comparator's unknown codec, duration and frame-rate limits are not invented.

### Review, collaboration and storage

Element comments bind to artifact/version/element IDs; motion comments also bind to
a scene and time range. Changed or removed targets are visibly stale. A model
mention alone is not authorization to execute tools. Explicit Send submits the
reviewed comment through normal task admission. Multiple pending Markdown edit
requests retain individual file/version/range targets and are submitted together;
the user can remove any pending request before sending.

Shared artifacts use the existing user-owned sharing direction and scoped clients.
View, comment, edit, model use, connector use and sharing authority remain distinct.
Personal state and intentionally shared state cannot alias or leak between users.
Changing a role or revoking a client must be enforced by the owner, including after
reconnect. Presence is optional. Concurrent human/model edits require observed
convergence and conflict handling; text-file CRDT support alone does not qualify
element-based collaboration. Responsive mobile clients use the same owner and
replay rules, not a second mutable artifact store.

Effective workspace/group/user policy must name its effects on creation, templates,
existing artifacts, public links, named invitations, model calls and connected
tools. Hiding a template does not enforce permission. Revocation semantics are
explicit, with no claim that a creation switch revokes already shared files.

### Design systems, encryption and editable export

Design-system packages contain versioned, licensed tokens, components, fonts and
assets that can be selected across documents/decks/designs. Imports preview files,
ownership and intended visibility, validate each item and preserve originals.
Repeated imports are idempotent. Destination edits are kept; changed source packages
produce a conflict/review result instead of overwriting them. Unsupported files stay
recoverable. Reports survive restart. No migration silently broadens access.
The local package import, licensed versions and applying a version to HTML artifacts are
specified in `specs/design-systems.md`.
The editable motion document, scoped edits, playback and local MP4 export (row 1574) are
specified in `specs/editable-motion.md`.

Opt-in artifact encryption covers specified version objects, review data, metadata,
derived previews and their temporary plaintext lifecycle. Reuse the existing key
owner and recovery mechanisms where applicable, but qualify artifact coverage
separately from encrypted transcripts/attachments. Verify locked access, migration,
rotation, recovery, restart and cleanup; do not promise protection from an authorized
unlocked process or erase the only recoverable copy.

Direct Google Docs/Slides export selects an authorized account and destination and
creates a genuinely editable native document/deck. The user reviews the transfer
scope. Persist the remote result identity so a retry after an uncertain response
cannot silently create duplicates. Reopen in the actual destination and verify
editable text/objects, layout, assets and account isolation. Local Drive-folder
copying, opening a URL and an exported screenshot are separate capabilities.

## Ownership and boundaries

The workspace's Local Host artifact service remains the sole owner of document
versions, permissions and persisted job metadata. Dashboard query execution is a
Host-owned operation behind a validated public service contract. Main owns native
dialogs, sandbox mounts and encoder processes, not task/document state. UI accesses
services through hooks and native operations through `IPlatformService`.

Every operation carries the task, `workspaceIdentity?.trim() || workspacePath`,
remote session where applicable, artifact version and request identity. Admission
and the final asynchronous apply both check the current owner/lease and selected
version. Replayed commands use existing idempotency and CommandInbox ordering;
there is no parallel task queue. Desktop streams and mobile snapshot/replay are
projections of the same Host state.

Generated content remains inside the artifact sandbox. It receives no arbitrary
filesystem, network, SQL, shell or encoder access. Query execution and export are
specific trusted operations with bounded inputs and outputs. Preserve current
model budgets, tool allowlists, approvals and stale-result defenses. Local work
remains usable offline; external routes require authentic user configuration.

## Implementation order and verification

First qualify local query-backed dashboards with visible provenance. Then qualify
an exact chart snapshot to editable motion, followed by a real local MP4 export.
Advance collaboration, design-system import, encryption and external destination
adapters as separately reviewed increments. Optional Motion Canvas and DuckDB
reuse candidates need exact dependency/license/platform review before adoption;
the announcement does not reveal its proprietary implementation.

Use the research packet's scenario IDs to distinguish deterministic behavior,
real-model authoring, real Electron controls, offline behavior, actual exports,
restart, external credentials and mobile/shared-client acceptance. Run required
type, lint, architecture and workspace-freshness checks for source changes. A
research document, source contract, passing mock or visible button alone cannot
promote a ledger row to Have.

## Deeper review: focus and exporter boundaries

The dated follow-up adds two planned cases to the original 32, without changing
their history. Artifact focus must move predictably between the conversation,
panel header and content. Escape closes an inner editor, menu or comment before
the outer panel; closing the panel restores the originating control or an explicit
fallback. Nested object navigation and editor-area shortcuts apply only to editors
that expose those structures. Verify actual pointer targets as well as keyboard
and VoiceOver paths; successful keyboard use does not qualify a broken click path.

Comment mode exposes its state, target and open count accessibly. Read-only clients
cannot mutate comments. Posting a comment, editing one and sending a reviewed
request to the model remain separate owner-admitted operations. Preserve explicit
Send and stable artifact/version/element identity through every input method.

Renderer and exporter dependencies require separate provenance. At the reviewed
Motion Canvas revision, the core/editor declare MIT while the FFmpeg exporter
manifest declares GPLv3 and its binary dependency downloads executables at install.
Do not infer exporter terms from the repository root license. Any adopted adapter
must use validated, bounded operations and owned paths; do not expose a framework's
development server directly to generated artifact code. A Mac ARM package label
or an MP4 extension does not establish native runtime or hardware encoding.
