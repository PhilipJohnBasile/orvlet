# Read-only task link (row 3152)

## Goal

A task's menu can create a local link that shows a **read-only** view of that task's transcript and
its allowed attachments to anyone the owner gives the link to. The link works only while sharing is
enabled on this Mac and only from this Mac. Nothing is uploaded, published or relayed by a hosted
service; the link, capability and share records are never stored on disk, and revoking the link ends
access at once. Recovering a legacy attachment may add a task-owned copy in the existing local
artifact store; it never writes to a hosted service and never deletes or rewrites the original file.

This is not live session sharing (`specs/collab.md`) and not an artifact share
(`specs/remote-control-shared-artifacts-row1364.md`). It needs no paired device, no account, no
remote-control listener and no `guests` inbox (row 3155 is out of scope). It also adds no command,
prompt, approval or question surface: a reader can read, nothing else.

## Creating, showing and revoking

- In a task's menu, **Share read-only link…** opens **Share a read-only link**. The sheet explains,
  before anything listens, that anyone with the link can read this task's transcript and attachments
  while sharing is on, that nothing is uploaded, and that **Stop sharing** revokes it. Only the
  explicit **Create link** button starts anything.
- Creating a link needs the task open in the window that asked. The link is an unguessable capability
  URL served over plain HTTP on loopback only, for example
  `http://127.0.0.1:<ephemeral-port>/s/<capability>`.
- The sheet shows the link with **Copy link** and **Stop sharing**. The task may be shared once per
  task; asking again shows the existing link and the same **Stop sharing** button. Different tasks may
  be shared at the same time, each with its own capability and its own listener; one link never
  reveals another task.
- A share ends, and its listener closes, when the owner presses **Stop sharing** in any of their main
  windows, when the window that created it closes, when Orvlet quits, or when the task can no longer be read in that window. A
  restart does not resume a link: nothing about the share is written to disk.
- The link is a capability: possession grants read access until the share is revoked. The owner is
  responsible for who receives it; the sheet says so.

## What a reader receives

- The task title and a transcript traversed through bounded pages (user and assistant text, and one line per tool
  call with its name, redacted subject and status). Every text passes the conversation-export secret
  redaction (`redactExportText`), including titles, subjects and attachment file names. Private
  `!!` turns are left out.
- The rows the same read-only projection already uses for sharing: no reasoning, no tool output or
  file contents, no model, mode, cost, project path, terminal, plan approval, approval question,
  interaction id or command. `pending` requests are not part of this projection at all, so the page
  cannot show or answer one.
- Attachments listed by the task's own user messages: file name, MIME type and size only. The bytes
  are served only for an attachment id that is in the current projection and within the validated stored-reference and
  MIME policy; there is no path, URL or reference to the local file in the page. Images, plain
  text and PDF are allowed; everything else is offered as an opaque download. Attachments are always
  sent with `Content-Disposition: attachment` and a sandbox CSP, never as an inline page.
- The page states that it is a read-only copy, that it is served by this Mac while sharing is on, and
  when it was read. It never updates itself and runs no script.

## Ownership

```text
reader browser ── HTTP (loopback capability) ──> Main TaskShareController
                                                   (listener, capability hash, share scope)
                                                        │ validated read request
                                                        ▼
                              window renderer (TaskShareHost, V4 pane provider)
                                   │ conversation lease + attachment reader
                                   ▼
                              Local Host / remote host owns the workspace
```

- **Main** owns the listeners, the share records (scope, capability hash, creating window) and the
  capability check. It holds the capability only in memory (the sheet can copy it while sharing is
  on), never writes it, and never logs it. It never reads a workspace, a conversation or an
  attachment file, and never sends an agent command.
- **The window that created the share** owns the projection and the attachment bytes. It holds a
  conversation lease routed by `workspaceIdentity?.trim() || workspacePath` and the remote session
  id, and reads attachments through its own workspace transport, so a remote task's attachment is
  read on that remote host. It re-checks before answering that the share's exact workspace identity,
  remote flag and task id still name a task it can read.
- A share's scope is the exact workspace key, remote flag and task id. A path alone never matches a
  remote identity, and a project at the same path under another identity is a different scope.
- The Local Host and agent runtime retain their existing ownership; read-only query extensions use
  their public validated protocols. The share has no route to a
  command, an approval, a question, settings, another task or the file system.

## HTTP

Every request is checked before any work: exact `Host` (`127.0.0.1:<port>`), same-origin `Origin`
when present, `Sec-Fetch-Site` same-origin or none, the capability in the path compared in constant
time with the stored SHA-256 hash, and a small per-source rate limit. No CORS headers are sent.

| Method and path                        | Purpose                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /s/<capability>`                  | the escaped, read-only HTML page; 404 for an unknown or revoked capability, 404 when the task is not open on this Mac                                   |
| `GET /s/<capability>/transcript.json`  | the same projection as data (`{ taskId, title, takenAt, items, attachments, cursor, nextCursor }`) for a reader that asks explicitly; no paths, no command surface |
| `GET /s/<capability>/attachments/<id>` | one allowed attachment's bytes; 404 for an id outside the requested page; bounded chunks stream the complete allowed stored artifact                                         |

The page and every JSON response carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a Content Security Policy with
`default-src 'none'`, no scripts and `frame-ancestors 'none'`. The HTML escapes every value; no
transcript text is ever inserted as markup. Attachment responses carry
`Content-Security-Policy: sandbox; default-src 'none'` and a MIME type from the allowlist; HTML, SVG
and unknown types are `application/octet-stream` downloads.

## Failure semantics

- The listener cannot start: the sheet reports the error and no link is created.
- The task's window closes, the task is closed or the workspace is unreachable: the share ends; later
  reads are 404.
- An unknown, revoked, altered or missing capability is 404 without revealing whether a share exists.
  Revocation closes that link's listener as well, so its next read fails with a closed connection;
  a request on a still-open listener for the revoked scope is never served.
- A reader that asks for an attachment not in the current projection gets 404; a changed projection
  removes the old id's access immediately.
- Nothing is retried automatically and no request leaves the loopback interface.

## Verification

- `tests/task-share-read-only-link.row3152.test.ts` starts the real controller and real loopback
  listeners with a scripted window backend, then makes real HTTP requests: create, page,
  transcript JSON, allowed attachment, an attachment outside the projection, a `Host` mismatch, a
  revoked link, two concurrent links for two tasks with no cross-read, and a controller shutdown that
  closes a listener and its open sockets. It also checks that HTML is escaped, that no approval or
  command text appears and that the capability is not written anywhere.
- `tests/task-share-coverage.row3152.test.ts` and the production Host/renderer coverage tests verify
  complete paging and bounded downloads, exact cursors, redaction, private turns and revocation.
- `apps/orvlet-cli/packages/bootstrap/test/task-share-attachment-recovery.row3152.test.ts` proves
  exact persisted-reference recovery, missing/changed original availability, prepared/resized and
  pasted artifact size identity, foreign/private refusal, no arbitrary path input and no path or
  reference leakage to a reader.
- `apps/orvlet-cli/packages/core/test/attachment-media-resolver.row3152.test.ts` proves a
  transformed local image persists prepared-byte size/digest in metadata while `contentBlock.source`
  retains the original pick's size, digest and path.
- `apps/orvlet-cli/packages/bootstrap/test/attachment-upload-registry.row3152.test.ts` proves a
  clear during the awaited commit cannot republish committed authority, including when the same
  key is begun again.
- `tests/task-share-coverage.row3152.test.ts` adds real loopback unavailable-link and exact
  recovered-byte cases; UI Host tests prove an unavailable descriptor never requests bytes.
  These are source/loopback checks. The parent still owns real Electron acceptance with a
  disposable profile, a large path image, a pasted image and revoke.
- Real app (parent owns this run): open two tasks in one window, create a link from each task menu,
  open both links in a separate browser, confirm the transcripts and one attachment each, stop one
  and see the next request fail, stop the other, then quit Orvlet and confirm both listeners are
  gone. This acceptance command is recorded in the row receipt; it is not claimed by the unit and
  local-HTTP checks here.

## Sol review corrections (2026-11-06)

Main rechecks share liveness after every awaited answer; late answers cannot restore revoked
access. Creation verifies a readable matching snapshot before binding a socket. A failed current
snapshot ends the share. Pending relay reads are bounded and registered before delivery.
The HTTP endpoint refuses cross-site navigation as well as cross-site subresources.
Attachment resolution must match the currently advertised page before any read. A canonical
task-scoped stored artifact reference is preferred; filesystem, URL, traversal and foreign-task
references never enter the reader page or its HTTP surface. Legacy path-only parts may be recovered
only through the exact persisted attachment reference and the bounded owner route below. Artifact-store symlink and allocation enforcement is covered separately by a temporary-file fixture;
loopback tests alone do not establish that filesystem boundary.
The renderer starts one attachment read per request, aborts it on disposal/timeout, and checks that
the same current attachment remains authorized before returning bytes. Read-only panes cannot
create links. No command or write authority is exposed to a reader.


### Stored attachment read enforcement

The existing NodeToolArtifactStore remains the file owner. Its artifact reads reject symbolic-link
session directories and leaf files and verify opened file identity before consuming bytes. The
public artifact read request gains an optional maximum encoded byte count; the existing prompt
attachment owner supplies its decode limit plus bounded data-URL/encryption overhead. Reads consume
at most that count plus one byte, including files that grow after stat. Existing unbounded callers
retain their size policy. No second artifact store or filesystem reader is introduced in Main.
The renderer accepts only the owner-proven sharing ref it was just given: a canonical task-scoped
stored artifact, or the durable copy the owner made from an exact persisted legacy reference. A
legacy path is never a reader reference; it is resolved only inside the task's own attachment owner.


The existing conversation transport gains a read-only sharing purpose on its attachment read
options. It uses the already validated `conversationAttachmentReadV4` route (including row/entity
and attachment index), which supports opaque binary downloads as well as previews. It does not use
media-preview-only authorization or return a local file URL. The full-coverage candidate replaces the former 8 MiB accumulation policy with bounded range
reads, stable stored-artifact binding and a Host cursor check before publishing each chunk.

Revocation and owner-window loss invalidate matching capabilities synchronously on admission,
before queued listener cleanup. Shutdown marks the controller closed, invalidates all grants
and cancels pending probes before awaiting creation cleanup. Creation rechecks controller/window
liveness after both the snapshot probe and listener startup. A late result cannot publish a grant.
The escaped script-free page uses `sandbox allow-downloads allow-same-origin` so its own
attachment navigation retains the listener origin; scripts and forms remain prohibited.
Attachment responses keep their opaque sandbox and forced-download disposition. External
cross-site requests remain refused.

## Complete history and bounded download candidate

The conversation Host remains the single owner of history. A read-only mode on its existing
rowsRange query returns at most one redacted message segment (8,000 characters) and twenty
attachment descriptors per response. Exact cursors contain the Host log epoch, revision, upper
row bound, row ID and segment offsets. A changed epoch/revision rejects continuation; readers
restart explicitly. No task history cache or second task store is created. Text is redacted before
segmentation so splitting cannot reveal a secret. Private turns, reasoning, tool output and
approval state remain excluded. Page links are ordinary escaped links in script-free HTML.

Stored attachment downloads use the existing row/entity/index-authorized conversation attachment
route, with read-only sharing explicitly requested. Each chunk is at most 512 KiB and bound to the
same stored artifact identity, size and modification metadata. The artifact owner reads with a
bounded working buffer; sealed artifacts authenticate before returning any requested bytes.
Main streams successive authorized chunks with backpressure and rechecks grant liveness after
every await. Revocation, window loss and shutdown deny subsequent pages and chunks, including
late results. Neither Main nor the renderer reads arbitrary paths. A legacy path-only part is
recovered only inside its task's attachment owner from the exact reference already persisted on that
message's FilePart; a missing, changed, oversized or unreadable original becomes an explicit
unavailable descriptor rather than arbitrary-path access. No user data migration is required for a
link, and the original file is preserved.

The production desktop platform forwards all six sharing preload capabilities, including state
and read subscriptions and their unsubscribe callbacks. An older preload without a capability
leaves the corresponding platform member absent so UI capability detection remains accurate.

Remote grants also bind the exact remote session ID supplied by the pane and the Agents page entry.
The workspace identity fallback remains `workspaceIdentity?.trim() || workspacePath`; the path is
never substituted for a remote identity. A changed remote session cannot answer an existing grant,
and a restarted Host invalidates its page cursors through the log epoch. Services only forward
validated paging/range options over the existing trusted connection and do not own any share state.

Menu requests include the exact remote session ID. Consent sheets match project identity, task
and session together; an absent session cannot fall through to another mounted pane. Changing
that binding closes the old sheet. Transcript continuation also pins the projection sequence,
which advances on streamed text deltas even when command revision remains unchanged. A changed
sequence rejects continuation and requires an explicit restart, preserving redaction offsets.


## Persisted stored-reference discovery for live uploads

A live task's immutable input intent can retain its staging/upload reference even after the runtime
has saved the same attachment as a canonical task-owned FilePart. Sharing resolves only the current
public page's bounded attachment indices through the existing app attachment owner and its exact
persisted session/message/FilePart. A same-session canonical metadata artifact URI or FilePart URL
is the authority; a current filesystem path, upload URI from another session, filename, cache file
or file existence never establishes sharing authority. Metadata discovery performs no artifact or
filesystem reads and creates no durable state, migration, cache or duplicate artifact owner.

The gateway overlays those owner-proven references only in the transient sharing projection, using
the existing redaction/pagination function. It does not rewrite CommandInbox intents or mutable
conversation rows. The Host log epoch, command revision and projection sequence are rechecked after
metadata discovery; stale results fail rather than publishing attachment targets. The advertised
row ID/entity ID/index maps through the publisher to the exact persisted message. Download admission
repeats that discovery for the exact target and requires the advertised canonical URI to remain the
same; the existing artifact owner performs bounded range reads and binding checks. Owner resolution
must not silently substitute changed canonical content for a request naming a previous stored URI.
Legacy-only parts without a canonical copy are resolved through the exact persisted-reference
recovery below; without a readable original they remain an honest unavailable descriptor.
Ordinary preview/path behavior and remote workspace/session/lease routing are unchanged.

Regression coverage includes the public-app failure shape: a live user-row upload reference from a
staging session, with a different canonical stored URI on the exact task/message FilePart. The share
must advertise and read that stored copy while preserving the original immutable intent, excluding
private/foreign/legacy targets and denying epoch/revision/sequence changes during discovery or read.

Sharing also checks that the gateway remains active and its session map still owns the exact
captured publisher. Check this after readiness and after every owner metadata or range await.
Session removal, publisher replacement and gateway disposal reject continuations even when the
obsolete publisher retains unchanged epoch, revision and sequence values. Already-read bytes must
be discarded after ownership loss. These checks use the existing gateway lifetime owner and do
not create a separate lease or accepted-work registry.

## Attachment size identity, prepared copies and exact legacy recovery

The attachment owner, not renderer metadata, establishes the byte count a reader downloads.

- **Stored artifact size.** For a canonical same-session artifact reference, discovery reads the
  artifact owner's actual decoded length and MIME (a bounded one-byte range read, guarded by the
  owner's encoded-size stat where available). The persisted `metadata.sizeBytes` may describe the
  original pick or an input data URL, not the prepared artifact on disk. It is never advertised as
  the download length. An artifact whose actual length exceeds the 8 MiB sharing bound, or whose
  owner read fails, is unavailable rather than a mismatched link.
- **Prepared copies are disclosed.** A picked, resized or re-encoded image is served from the
  prepared artifact that the task already owns. The descriptor says it is a prepared copy and
  never claims those bytes are the original file. At attachment persistence the FilePart's
  `metadata.sizeBytes` and `metadata.sha256` describe the prepared bytes that `url`/`artifactUri`
  actually serve; the original pick's size, digest and path remain in the source block and
  `metadata.originalUrl`. Pasted image data-URL text length is never advertised as the decoded
  download size.
- **Legacy reference eligibility.** A persisted FilePart with no canonical stored reference may
  be recovered only from the exact reference already persisted on that same session, message and
  FilePart: a `file`/`symbol` source path, `metadata.originalUrl`, or a `url` that is itself an
  absolute local path. A renderer-supplied path, a filename match, a directory search, a preview
  cache, another session/message/part, or a foreign `orvlet-artifact://`/URL reference never
  establishes authority. If an artifact-looking field is present but not a canonical same-session
  reference, the part fails closed and no other field is tried as a legacy path.
- **Exact owner read and durable copy.** The owner may read that exact reference once with its
  existing filesystem port and the 8 MiB bound, verify a persisted size and digest when they are
  present and trustworthy, and write the bytes as a task-owned data-URL artifact in the existing
  artifact store. The link advertises only the resulting canonical artifact reference. The copy is
  an in-process, per-task discovery cache for the life of the task owner; the link itself still
  writes nothing to disk, and restarting Orvlet does not resume the link. The original file is
  read only and is never renamed, rewritten or deleted.
- **Honest unavailable state.** A legacy part whose exact reference is missing, not a regular
  file, too large, unreadable, or fails a recorded size/digest check is shown as an unavailable
  attachment: redacted name and MIME, no download link, no path, no reference and a 404 for any
  hand-made id request. The page says no stored sharing copy is available; it never says the
  original file was deleted or restored to a remote reader. Foreign, private and unknown parts are
  omitted entirely.

Discovery and download repeat the same resolution for the exact current public row/entity/index
and persisted FilePart. A download must name the exact reference just advertised; a changed
recovery copy, canonical artifact or part fails the existing epoch/revision/sequence fence. The
renderer never receives a legacy path or recovery target, and Main still has no filesystem,
workspace or attachment access.

## Stable legacy reads and persisted byte identity

Legacy recovery requests a bounded `requireStableIdentity` filesystem read. The filesystem owner
pins the resolved parent and regular leaf, opens without following a leaf symlink, and compares
path, parent and descriptor identities plus mutation timestamps before and after reading. The
result must explicitly certify `stableIdentityVerified`; an older or unsupported filesystem owner
cannot silently grant recovery by ignoring the request flag. Changes or symlinks yield unavailable
without an artifact write. Existing generic filesystem reads keep their previous behavior.

Recorded SHA-256 checks accept both bare hex and the filesystem revision's `sha256:` prefix.
Malformed recorded sizes or digests refuse recovery, including cached copies, instead of silently losing their check.
New original-image provenance records canonical bare-hex digests computed from the bytes read.

Prepared image FileParts persist `originalSizeBytes` and `originalSha256` in their attachment
metadata, alongside the original path provenance. These additive fields survive the ordinary
user-message persistence path. Existing `sizeBytes` and `sha256` continue to describe the prepared
artifact served to readers; original provenance never substitutes for that served-byte identity.

Reference classification examines all persisted artifact-bearing fields before choosing a copy.
A foreign or conflicting artifact reference excludes the attachment even beside a valid same-task
artifact. Hosted and data references cannot fall through to a legacy local source or original
path. A valid canonical copy may retain a nonlocal `originalUrl` as provenance, but that provenance
never authorizes a filesystem read. Discovery and download apply the same classification.

## Upload registry commit fencing

`AttachmentUploadRegistry.commit` owns staged authority. If `clearConnection`, `clearSession`,
`clear`, TTL pruning or a later `begin` for the same key removes the staged upload while
`putSessionAttachment` is awaited, the late completion must not install a committed record. The
completed artifact may remain by ordinary retention, but the commit reports failure and a later
lookup is not "committed". Resumed commits and successful commits keep their existing idempotent
behavior.

Expiry is authority expiry even while an artifact write is pending. Pruning removes expired
staged records regardless of their commit promise, and final commit admission checks expiry again
without requiring a prune call. An expired completion cannot replace a newer staging record.

### Artifact reader receiver preservation

Canonical discovery invokes the artifact reader through its owning store. Adapter methods may depend on their receiver for the storage root; extracting a method must not silently turn readable attachments into unavailable entries. A receiver-dependent regression guards this production boundary.
