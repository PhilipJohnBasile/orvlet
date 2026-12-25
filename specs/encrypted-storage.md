# Encrypted local storage

## Goal

A user who shares a Mac account, does not use FileVault, or backs up the Orvlet data folder to a
place they do not fully trust can have Orvlet encrypt task transcripts and attachments at rest. It
is opt-in and off by default. Plaintext on disk protected by FileVault stays the default, because
an encrypted store depends on a key that can be lost.

Reference: Osaurus "Encrypted local storage (opt-in)" (Keychain-held data key, detection-first
opening, resumable conversion both ways, a plaintext posture marker). No code was copied.

## Why content columns, not the whole database

SQLCipher is not available: the agent and the Host use Node's built-in `node:sqlite`, which has no
codec. So Orvlet encrypts the **content** it stores (columns and files) with AES-256-GCM and leaves
the database structure, identifiers and timestamps in plaintext. Every encrypted value is
self-describing, so each value is opened according to what it is on disk (detection first), a
database can hold a mix during a conversion, and a conversion can stop at any row and resume.

## Key

- A random 32-byte data key and a random 16-hex-character key id are created when the user turns
  encryption on. The key is saved in Orvlet's credential store under `storage:transcript-key`
  (`specs/standalone-desktop.md`: the Host owns the file and Main encrypts it with Electron
  `safeStorage`, whose key is the "Orvlet Safe Storage" item in the macOS Keychain). The key is never
  derived from machine or user metadata and is never written anywhere else.
- Generic renderer credential RPC cannot read, save or delete the `storage:` namespace.
- The Host loads the key when it starts (or when encryption is turned on) and keeps it in memory.
  An agent process asks its own Host for it once (`interaction/requestStorageKey { keyId }` over
  the agent's private stdio pipe, answered only for the current key id) and keeps it in memory. The
  plain `orvlet` CLI has no Host: it can open plaintext rows of the same database but not encrypted
  ones, and it refuses to write to a database in encrypted mode.
- **Losing the key makes the encrypted data unreadable, by anyone, including the user.** This
  happens if the Keychain item is deleted or reset, if the data folder is restored on another Mac or
  user account without it, or if the app is re-signed so the Keychain no longer grants it. The
  interface says so before encryption is turned on and asks for explicit confirmation. There is no
  recovery key.

## Formats

- **Values:** `orvenc2:<key id>:<base64url(iv ‖ tag ‖ ciphertext)>` with a 12-byte random IV, a
  16-byte GCM tag and additional authenticated data `orvlet:v2:<table>.<column>:<row key>`, where
  the row key is the JSON array of the row's identity: the primary key (`id`) for `message`, `part`,
  `session_entry`, `input_history`, `session_input` and `session`, `[session_id, position]` for
  `todo`, and the task id for the task index (not the workspace key, which a data migration may
  rewrite). A value therefore cannot be moved to another column, another row or another task: it
  fails authentication and is locked like a wrong key, never shown as the other row's content.
  Every writer seals with the row's key; forks and copies go through the store and are sealed again
  for their new rows.
- **Plaintext that looks like an envelope.** In plaintext mode (and for columns the guard leaves in
  plaintext, such as titles without **Also encrypt task titles**) a value that starts with `orvenc`
  in any letter case, or with `orvraw:`, is stored with the escape prefix `orvraw:`, which a reader
  removes exactly once. Every other plaintext (JSON, ordinary text) is stored unchanged. So a todo,
  title or prompt that a prompt-injected model wrote as `orvenc2:…` reads back as that text in both
  modes and through conversions, and an escaped value never passes a guard as ciphertext. The
  task index's search text (`searchable_text`) is an FTS column that is never opened through the
  cipher and is not escaped.
- **Format 1** (`orvenc1:…`, additional data without the row) was written only by unreleased
  development builds. It is not read: such a value fails with "This task was encrypted by a
  development build of Orvlet in a format that is no longer supported, so it can't be read. Delete
  the task to remove it." (`UnsupportedStorageFormatError`, a kind of `EncryptedStorageLockedError`,
  so the task list shows "Encrypted task"). Conversions leave format 1 values as they are in both
  directions. Migration `0026_encrypted_storage_guards_v2` (session store) and
  `0011_task_sealed_content_v2` (task index) replace the guards of `0025` and `0010`, which accepted
  only `orvenc1:`, with the same triggers for `orvenc2:`; `0025` and `0010` are unchanged, so a test
  profile that applied them still opens.
- **Files:** the 8 bytes `ORVENC1\0`, the 8-byte key id, the IV, the tag and the ciphertext of the
  whole file, with additional data `orvlet:file`. Files are written to a temporary name, flushed
  and renamed, so a file is always complete in one form or the other.

## What is encrypted

Session store (`cli/db/db.sqlite`, the agent):

| Table.column | Encrypted |
|---|---|
| `message.data`, `part.data` (messages, text, reasoning, tool calls and results, inline attachments) | yes |
| `session_entry.data` (session events and entries) | yes |
| `input_history.text` and `.attachments` (prompt history), `session_input.payload` (queued input), `todo.content` | yes |
| `session.title` | only with **Also encrypt task titles** |

Task index (`v2/tasks-index.sqlite`, the Host):

| Column | Encrypted |
|---|---|
| `meta_json` (title copy, last error, change summary) | yes, as one value |
| `searchable_text` (the task's text for search) | moved: the column is kept empty and the text is stored encrypted in `sealed_text` (migration `0010_task_sealed_content`) |
| `title` | only with **Also encrypt task titles** |

Files (the agent's artifact store, `cli/artifacts/**`): attachment artifacts, uploaded prompt
attachments, persisted tool-result media and checkpoint snapshots. They are read back through the
artifact store, which opens them. A large tool output whose path the model is told to read with the
Read tool (`readByPath` on the write request) stays plaintext, because Read and shell commands open
it directly. The conversion encrypts every file under the folder, including those written before.

**Stays plaintext** (metadata, stated in the interface): ids, timestamps, workspace paths and
identities, task status, mode, model and provider ids, token usage and costs (`model_usage`,
`turn_usage`, `tool_usage`, which hold tool names but no content), permissions and settings,
collections, automations and their prompts, dynamic-workflow journals and script-workflow runs
(`dwf_*`, `workflow_*`), goals (`session_target.objective` and `.summary_title`,
`session_target_next.objective`), subagent and workflow-actor labels (`session_task_link.label`),
permission rules (`permission.data`), model rooms (`rooms/v1/<roomId>.json`, `specs/model-rooms.md`: the
whole room transcript), the Host's artifact version store (`artifacts/v1/**`, `specs/artifacts.md`)
and review comments (`review-comments/v1/<taskKey>.json`, `specs/review-feedback.md`: the comment
text and the quoted lines) unless the separate artifact and review encryption below covers them, task outputs
(`task-outputs/v1/**`, `specs/present-deliverables.md`: output titles, paths, descriptions and
redacted link URLs), publishing destinations and publication records (`publishing/v1/**`,
`specs/publishing.md`: folder paths, gist ids and links), and in the task index suggested tasks (`task_suggestions`:
title, prompt, reason), chapter pins (`task_chapter_pins.title`) and historical off-peak task prompts
(`off_peak_tasks.prompt`; that table is retired and nothing writes new rows, `specs/vendor-service-removal.md`),
`session.summary_diffs`, project memories (`cli/memories`), logs, and
titles unless the user chose to encrypt them, and large tool outputs the model reads by path. A
session store at a custom `storage.sessionDbPath` is not converted; only the default
`cli/db/db.sqlite` of the data folder is. Media caches (`cli/image-cache`, `cli/pdf-cache`,
the video cache) hold plaintext copies that tools and previews open by path; turning encryption
on deletes them (they are recreated from the encrypted originals when needed, and the user-started
storage cleanup, `specs/storage-cleanup.md`, removes copies older than 24 hours — nothing deletes
them on a timer). `/session`'s Encryption row (`specs/model-cost-and-budgets.md`)
names these limits when encryption is on: what is encrypted, then every plaintext store of this list
in plain words (IDs, dates, workspace paths, model and provider names, token usage, settings,
collections and permission rules; goals, code change summaries, subagent labels, automations and
their prompts, workflow journals and runs, model rooms, task outputs and publishing records,
suggested tasks, chapter pins and historical off-peak task prompts, project memories and logs; the
artifact version store and review comments unless **Encrypt artifacts and review comments** is on;
large tool outputs the model reads by path; cached copies of image, PDF and video attachments, which
user-started storage cleanup removes after 24 hours; and a task database at a custom location, which
is not converted), and that model input/output records are
not encrypted. When this list changes, that sentence (`chat.sessionInfo.encryption.onExceptions`)
changes with it.

## Posture and guards

- **Posture marker** `v2/storage-encryption.json` (plaintext by design; it holds no secret):
  `{ schemaVersion: 1, mode: "plaintext" | "encrypted", encryptTitles, keyId?, conversion? }`,
  where `conversion` is `{ direction: "encrypt" | "decrypt", startedAt, lastError? }` while a
  conversion is unfinished. Only the Host's encrypted-storage service writes it, under a file lock.
- **Write guards in each database.** The session store keeps `local_setting(scope 'storage',
  scope_id 'global', namespace 'encryption')` keys `mode` and `titles`; the task index keeps the same
  two keys in `task_storage_setting`. Migration `0025_encrypted_storage_guards` (session store) and
  `0010_task_sealed_content` (task index) add triggers that **abort** any insert or update that
  would store a plaintext content value while `mode` is `encrypted` (and a plaintext title while
  `titles` is `encrypted`). So a writer with a stale view, another window's Host, an older build or
  the plain CLI can fail, but never write plaintext into an encrypted store.
- Writers read `mode` from their database before each content write; no process keeps its own copy
  of the posture.

## Turning encryption on

Settings → Data & storage → **Encryption** → **Turn on…** opens a sheet that explains what is
encrypted and what is not, warns about losing the key, offers **Also encrypt task titles**, and
requires **I understand that if the key is lost my tasks cannot be read** before **Encrypt**.

1. The Host checks that OS encryption is available (fails closed with "macOS Keychain encryption is
   unavailable" otherwise), creates the key, saves it and reads it back.
2. It writes the marker (`mode: encrypted`, `conversion: encrypt`), then sets the guards in the task
   index and the session store. From this point every new write is encrypted.
3. It converts existing rows table by table in batches of 200 rows, each batch one transaction,
   each row updated only if it still holds the value that was read (compare and set), so a
   concurrent writer is never overwritten. Then artifact files, one by one. Then it deletes the media
   caches.
4. It repeats row passes until a pass that starts at least one second after the guards were set
   finds nothing left, rebuilds the task-search index (`rebuild`, `optimize`) so no plaintext term
   remains in it, checkpoints the WAL (`TRUNCATE`) and, when no other connection holds the database,
   runs `VACUUM` so freed pages holding old plaintext are dropped (`secure_delete` is already on for
   every connection). A busy database is vacuumed at the next start instead.
5. It clears `conversion` in the marker.

Progress (`done`/`total` rows and files, the current table) is shown in the settings row and
published at most every 250 ms.

## Turning encryption off

**Turn off…** confirms "Decrypt your tasks?" and then: guards to `plaintext` first (new writes are
plaintext), marker `mode: plaintext`, `conversion: decrypt`, row and file passes that decrypt, then
the key is deleted from the credential store and `conversion` is cleared. The key is deleted only
after nothing encrypted remains.

## Interruption and resume

A conversion can be interrupted at any point (quit, crash, power loss, kill). Every row and file is
complete in one form, and readers open both, so nothing is lost and everything stays readable.
When the Host starts and the marker has `conversion`, it resumes the conversion in the background;
the settings row shows its progress. A failed conversion keeps `conversion.lastError`
and offers **Resume**. Turning the other way during a conversion is allowed and simply reverses the
direction.

## Missing or wrong key

- An encrypted value whose key is not available, or whose authentication fails (wrong key,
  tampered data), is **never** shown or used as plaintext. The agent raises
  `EncryptedStorageLockedError`: "This task is encrypted and the encryption key is not available.
  Orvlet reads it from your macOS Keychain; if the Keychain item was removed or reset, the task can't
  be read." Writes in encrypted mode without the key fail with the same error.
- The task list shows such a task as "Encrypted task" with its dates; its content does not load.
- Settings → Encryption shows "Key unavailable" and offers nothing that would overwrite data.

## Search and indexing

- **Session search** (`specs/session-search.md`): in encrypted mode the FTS index holds no task text
  (the `searchable_text` column is empty, and with encrypted titles the title is ciphertext). The
  Host searches instead in memory: it decrypts the candidate rows' text of the requested workspaces
  and applies the same word rules (all words, each a prefix of a word in the title or text, case and
  diacritics ignored), ranks by title matches (×5) plus text matches, then `updated_at`, and builds
  the same snippets. Decrypted text lives only in the Host's memory for the request (plus a bounded
  cache of 64 MB, cleared when encryption is turned off or the key changes). SearchSessions and the
  command palette's `#` search behave as before.
- **Knowledge collections** (`specs/knowledge-collections.md`) index files the user chose, which are
  plaintext on disk already; their index is not encrypted and is not affected.
- **ReadSessionContext**, forks, exports and every other reader of a transcript go through the
  session store, which decrypts.

## Backups and exports

- **Conversation export** (`specs/conversation-export.md`) writes a plaintext file. With encryption
  on, the export dialog says "The exported file is not encrypted." Task bundles (the same dialog)
  and replay exports (`specs/session-replay.md`) are plaintext files too.
- The Encryption settings name what stays readable, including model rooms and review comments
  (`packages/ui/src/settings/encryptedStorageCopy.ts`, checked by
  `packages/ui/test/encryptedStorageCopy.test.ts`).
- **Database backups** that Orvlet makes before a migration or a data-folder move are byte copies:
  rows that were encrypted stay encrypted in the copy and need the same key.
- **Export logs** and diagnostic reports contain no transcript content.

## Artifact and review encryption (opt-in, separate key)

Transcript encryption leaves the Host's artifact version store and review comments readable. A
separate opt-in, also off by default, encrypts them with a user-controlled key (ledger row 1576,
`specs/dashboard-motion-parity.md`, "Design systems, encryption and editable export"). Either
encryption can be on without the other.

### What the user selects

Settings → Data & storage → Encryption → **Encrypt artifacts and review comments** → **Turn on…**
opens a sheet with two choices (at least one is required) and the key-loss confirmation **I
understand that if the key is lost these files cannot be read** before **Encrypt**:

- **Artifact versions** (`artifacts/v1/<taskKey>/**`): version objects (captured files and assets),
  version manifests, the index (paths, titles, versions, CDN approvals), thumbnails (derived
  previews), live artifact data (`live/*.json`: decisions, tool rules, budget, state) and set-aside
  copies (`*.corrupt-<time>`).
- **Review comments** (`review-comments/v1/<taskKey>.json` and set-aside copies): comment text,
  anchors and quoted lines.

While on, **Change selection…** applies a new selection (newly selected files are encrypted,
deselected files decrypted) with the same conversion.

### Key

- A random 32-byte key with a random 16-hex-character key id, created only by **Turn on…**, kept in
  the credential store as a keyring under `storage:artifact-keys`
  (`{ schemaVersion: 1, keys: [{ keyId, key, createdAt }] }`; Main encrypts it with `safeStorage`
  like the transcript key). It is saved and read back before the marker names it; Turn on fails
  closed when the credential store cannot keep it.
- The key never leaves the Host's encrypted-storage service and the two store ciphers it hands to
  the artifact store and the review comment store. Agents cannot ask for it
  (`interaction/requestStorageKey` answers only the transcript key id). The renderer-facing
  encrypted-storage service exposes status and commands only (`keyForAgent`, `start`, `idle` and the
  ciphers are not reachable over RPC), and generic renderer credential RPC refuses the `storage:`
  namespace. Remote clients reach the same renderer-facing service.
- **Rotate key…** creates a new key, saves the keyring with both keys and reads it back, points the
  marker at the new key, re-encrypts every artifact and review file with it, and removes the old key
  from the keyring only after nothing references it.
- **Turn off…** decrypts every file and deletes the keyring only after nothing encrypted remains.
- Losing the keyring makes the encrypted files unreadable, by anyone, including the user (same
  causes as the transcript key). There is no recovery key; the sheet says so.

### Format

- **File envelope:** the 8 bytes `ORVART1\0`, the 8-byte key id, a 12-byte random IV, the 16-byte
  GCM tag and the AES-256-GCM ciphertext of the whole file, with additional data
  `orvlet:artifact:v1:<scope>:<relative path>`. The scope is `artifacts` or `review-comments`; the
  relative path is the file's path under that store's root (`<taskKey>/objects/<sha256>`,
  `<taskKey>/index.json`, `<taskKey>.json`). A set-aside `.corrupt-<time>` copy keeps the binding of
  the file it was.
- **Lookalike plaintext:** a plaintext file that starts with `ORVART1\0` or `ORVRAW1\0` is stored
  with the prefix `ORVRAW1\0`, which a reader removes exactly once, so a captured file that happens
  to start with the magic round-trips in both modes and through conversions.
- Files are written to a temporary sibling, flushed and renamed. A temporary file holds the same
  bytes as the final file: never the plaintext of a file that is stored sealed.

### Posture and writers

- **Marker** `v2/artifact-encryption.json` (plaintext by design, no secret):
  `{ schemaVersion: 1, mode: "plaintext" | "encrypted", scopes: { artifacts, reviewComments },
  keyId?, conversion?: { reason: "encrypt" | "decrypt" | "rotate", startedAt, lastError? },
  updatedAt }`. Only the Host's encrypted-storage service writes it, under a file lock. It is a
  separate file from `storage-encryption.json`, so a build that does not know it cannot drop it.
- Every artifact write (capture, restore record, star, thumbnail, CDN approval, live data) already
  holds the task's index file lock; every review comment change now holds the comment file's lock.
  The writer reads the marker inside that lock before encoding, so no process keeps a copy of the
  posture. The conversion takes the same lock per task: a write that read the old posture finishes
  before the conversion handles that task, and every later write sees the new marker.
- In encrypted mode without the key, a write fails with "Artifact encryption is on, but its key is
  not available, so nothing was saved." and nothing is written. An unreadable marker also stops
  writes (fail closed); readers still open each file by its form.
- Commands (Turn on, Change selection, Turn off, Rotate, Resume) and conversions of every window's
  Host take one conversion lock next to the marker, so a command never changes the marker under a
  running conversion. A command that cannot get the lock within 2 s says "Another Orvlet window is
  changing artifact encryption." and changes nothing.

### Scoped reads and locked access

- Each file is opened by what it is on disk (detection first). A sealed file is opened only by the
  cipher of its own store, with the additional data of the path the store computed from the
  requested task. Ciphertext copied to another task, another object, another file of the task or
  the other store fails authentication and is reported locked, never shown as the other content.
  Object bytes are also checked against their SHA-256 name, as before.
- A missing or wrong key raises `ArtifactStorageLockedError` ("These artifacts are encrypted and the
  key is not available…" or "These review comments are encrypted…"). The index, live data or comment
  file is never set aside or replaced because it cannot be opened; the artifact pane and the review
  comments show the error, and Settings shows "Key unavailable".
- Stores constructed without a cipher (tests, older wiring) open plaintext and escaped files and
  report sealed files as locked.

### Conversion, restart, recovery and cleanup

- Turn on, Change selection, Turn off and Rotate write the marker first, then converge every file
  under both roots to the target posture: task by task under the task lock, each file replaced
  atomically. Progress (done and total files) is published at most every 250 ms.
- Leftover temporary files of interrupted writes (`*.tmp`, `*.orvart-tmp-*`) are deleted by the
  conversion under the same lock.
- A sealed file that is shorter than its envelope header (cut short by a crash or a full disk) is
  reported as damaged ("An encrypted artifact file is damaged or incomplete… The key is not the
  problem"), not as a missing key; it is left as it is, like every file that cannot be opened.
- A file that cannot be opened (missing key, damaged data) is left as it is. The conversion stops
  with `lastError` naming the count and the first path, keeps every key and offers **Resume**.
- An interrupted conversion (quit, crash, kill) leaves every file complete in one form, and readers
  open both forms with any key in the keyring, so during a rotation old and new files stay readable.
  At the next start the Host resumes it. In encrypted mode with no conversion pending, the Host
  checks at start for plaintext files of a selected scope (for example written by an older build)
  and encrypts them.
- The Host deletes no artifact or review data in any of these paths; the only key deletions are the
  ones above, after nothing references the key.

### Temporary plaintext copies

- Opening a version sends its bytes to the renderer and to Main. That is an authorized, unlocked
  process: encryption at rest does not protect against it. `readVersion` reports `encryptedAtRest`,
  and for such a version the pane asks Main for a memory-only mount: Main serves it from memory
  (at most 256 MiB for all such mounts, least recently mounted dropped first), never writes it to
  `artifact-mounts/`, and removes the plaintext disk copies of every other local task's and live artifact's versions that were
  opened before encryption was turned on (a pane that still shows one remounts it on demand), so no
  plaintext temporary of local content lives on until the next start. Two kinds of mount are left alone: MCP
  App mounts (not task content) and mounts of a remote workspace's versions (`remoteWorkspace` on the mount
  request), which that remote Host stores in plaintext and this machine's encryption does not cover.
  Print/Export PDF and thumbnails use that copy. **Print / Export PDF** on an encrypted version first asks
  "Export an unencrypted PDF?" and says the saved PDF is an ordinary file that is not encrypted; only
  **Choose location…** opens the save dialog. A saved PDF is a plaintext file the user chose to write.
- **Open in browser** is unavailable for an encrypted version, because it needs a plaintext copy on
  disk. The pane shows "Encrypted at rest" next to the version.
- Restore writes into the workspace (the user's own file, plaintext as before). Publishing and
  exports are plaintext by explicit user action.

### What stays readable

Directory and file names (task keys, artifact ids, version manifest and object names: the SHA-256 of
the plaintext, which shows whether two versions are identical and lets someone confirm a guessed
exact file), file sizes and times, the marker, source files in the workspace, and anything written
before Turn on by another program. The setting controls the local Host's stores: artifacts and
comments of a remote workspace are stored by that remote Host and stay plaintext there.

## Ownership

- The Host's `EncryptedStorageService` (`packages/services/src/encryptedStorage/`) owns the
  posture marker, the key in the credential store, the conversion and its progress. Windows' Hosts
  share the data folder: the conversion runs under the marker's file lock, one at a time; other
  Hosts follow the database guards, so a stale Host's write is rejected rather than stored as
  plaintext.
- The same service owns the artifact keyring, the artifact marker and the artifact conversion
  (`artifactKeyOwner.ts`, `artifactConverter.ts`); the artifact store and the review comment store
  own their files and encode them only through the scoped cipher handed to them.
- The agent's session store owns encryption of its rows (`session-store/content-cipher.ts`), and the
  artifact store of its files. The Host's task index owns its rows.
- The interface calls the service through `useEncryptedStorage` and `useArtifactEncryption` and
  never sees a key.

## Verification

- `tests/storage-encryption-envelope.test.ts`: value and file envelopes, AAD binding (column and
  row), wrong key, tampering, format 1 refused with a clear error, escaping of lookalike plaintext.
- `tests/storage-encryption-binding.test.ts`: in the session store and the task index, ciphertext
  swapped between two rows or two tasks is refused (never read as the other task's content); the
  guards refuse format 1 values and escaped plaintext in encrypted mode; plaintext that looks like an
  envelope of any format round-trips in plaintext mode, in encrypted mode and through an encrypt and
  decrypt conversion.
- `apps/orvlet-cli/packages/adapters/test/encrypted-session-store.test.ts`: rows written in
  encrypted mode are ciphertext on disk and read back; mixed rows; guards reject plaintext writes;
  missing and wrong key give `EncryptedStorageLockedError` and never plaintext; the artifact store.
- `tests/encrypted-storage-conversion.test.ts` (the killed conversion runs in a child process,
  `tests/fixtures/encrypted-storage-child.ts`, that kills itself with SIGKILL after 1, 5, 12 or 20
  committed batches or files): enable and disable with data in both
  databases and files; resume after the converter process is killed (SIGKILL) at several points with
  no data loss; interrupted then reversed; search in encrypted mode; performance on a large task
  (the numbers are printed).
- `tests/released-migration-checksums.test.ts`: released migrations unchanged.
- `tests/artifact-encryption.test.ts` (artifact and review encryption, with the
  credential store and the OS-encryption test double; no Keychain): envelope binding and lookalike
  escaping; Turn on with both scopes converts existing objects, manifests, index, thumbnails, live
  data, set-aside copies and review comments so no plaintext marker remains on disk, and new writes
  are sealed; a selection of one scope leaves the other plaintext and a changed selection converges;
  locked access after a restart without the keyring and with a wrong keyring (reads and writes refuse,
  nothing is set aside or overwritten); ciphertext moved between tasks, objects, files and stores is
  refused; the renderer-facing service and `keyForAgent` never yield the artifact key; rotation
  re-encrypts and prunes the old key; a conversion stopped after a few files resumes after a restart,
  including a stopped rotation that reads both keys; a damaged file stops the conversion with every
  key kept; a sealed file cut short (shorter than its header) is reported damaged, not as a missing
  key, and is left untouched; Turn off decrypts and deletes the keyring; stale temporary files are removed; plaintext
  written by a build without the feature is sealed at the next start; a second window's command waits
  for a running conversion and its concurrent write is kept.
- `tests/artifact-mount-memory.test.ts`: a memory-only mount writes nothing under the mount root,
  serves the files, removes an earlier disk copy of the version and the plaintext disk copies of
  several other tasks and a live artifact (a remote workspace's mount and an MCP App mount stay), has
  no file path for Open in browser and is dropped least recently mounted first beyond its byte bound.
- `packages/ui/test/artifactEncryptionSettings.test.tsx`: the settings row's status lines, Turn on
  with a selection and the key-loss confirmation, Change selection, Rotate key, Resume after a stop,
  Turn off, no commands without the key, and the artifact pane's "Encrypted at rest" state with a
  memory-only mount and no Open in browser.
- Real app (isolated profile, mock keychain): a profile with tasks, **Turn on…**, restart, tasks
  open and search works in the app, and the database file holds no plaintext of their text.
- Real app for artifact and review encryption (`tests/fixtures/artifact-encryption-real-app.row1576.mjs`;
  isolated HOME, mock keychain, scripted loopback model, no live capture): a Write-tool artifact and one
  review comment are plaintext on disk; Settings -> Data & storage -> **Encrypt artifacts and
  review comments -> Turn on...** (disclosure text and the no-recovery-key statement are checked) seals
  every file under `artifacts/v1` and `review-comments/v1`; a new version is sealed and shown "Encrypted
  at rest" with nothing under `artifact-mounts/`; restart reads the artifact and comment; **Rotate key...**
  re-seals every file with the new key id and prunes the old key; with the keyring item removed the app
  reports the locked state and changes no file; restoring it and **Turn off...** returns plaintext and
  deletes the keyring; the key is searched for in all files and process output. Receipt:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1576/`. Not run there: Print / Export
  PDF through the native save dialog, a conversion killed inside the real app (the SIGKILL case is covered
  by `tests/artifact-encryption.test.ts`), remote workspaces and a signed release build.

Last run (2026-09-26): 40,000 message parts in a 16.5 MiB session store encrypt in about 0.34 s,
read back in 0.16 s and decrypt in 0.27 s. In the isolated app (mock keychain), **Turn on…** with
titles encrypted converted an existing task; the database files then held no plaintext of it; a new
turn while encrypted was stored encrypted (the agent fetched the key from its Host); after a restart
the sidebar title and the transcript were readable, and `sqlite3` showed only `orvenc1:` values in
`part.data`, `session.title` and the task index. That app run predates format 2 (row binding); the
format 2 envelope, escaping and binding are covered by the tests above, and the real-app check has
not been repeated with format 2.

## Task deletion admission during conversion

The Host registers and releases each session-database connection through the shared Node task-store
admission helper. Conversion UPDATEs acquire the same durable connection claims as runtime writes,
so a task being converted cannot be hard-deleted while that conversion connection remains open.
Closing the connection releases its claims. Task-index connections do not participate in session
ownership. This changes neither credential retrieval nor encryption formats or guard settings.

## Existing adapter helper boundaries

NodeToolArtifactStore retains its encryption port, media flights and file writes. Session-target
mutations retain their original SQL and connection admission; row reads and decoding use that
same admitted connection. FileWorkspaceHookTrustStore retains its file, serialized mutations,
locks and cached own-process identity. Same-package helpers execute the original value projection,
row-read and filesystem utility bodies without creating another owner, queue or storage format.
The trust process probe receives the original cached own-start callback. Encryption, preservation,
refusals, write defenses, limits and public import paths remain unchanged by extraction.

## Session-store method ownership

The public SqliteSessionStore and its factories remain the only concrete session-store adapter.
Adjacent abstract method groups are inherited by that same instance: they never construct another
store or connection. The original connection constructor, admission counter, task writer token,
key readiness, close path and write-fault checks remain one instance-owned implementation.

Fork, import, message/input, target/usage, preference and workflow methods retain their original
transaction bodies and admitted this-calls. Internal protected access shares that existing owner;
no new package export, database, key, queue, admission counter or journal handle is introduced.
Storage-key awaits, insert-once conflicts, fork exclusivity, encrypted data and deletion defenses
retain their original ordering and checks. Restart history and public port contracts are unchanged.
