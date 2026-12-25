# Conversation import (Data Migration Wizard) — row 1623 first slice

Ledger row 1623 (Missing): import foreign sessions (upstream: Claude Code and legacy
ZCode Agent) into Orvlet. Acceptance needs real fixture corpora per source (malformed/partial
sessions refused without partial imports), source files byte-identical after import, and a
second run importing zero duplicates. Widening beyond the two upstream sources is out of scope.

## This slice (bounded, honest)

- **One source**: Claude Code session JSONL (`~/.claude/projects/<slug>/<sessionId>.jsonl`
  layout, one JSON object per line). Recognized line shapes only: `user`/`assistant` messages
  whose `message.content` is a string or an array of `text` blocks; `tool_use` blocks become
  inert tool entries (name + short subject, never replayed); `thinking`/`tool_result`/other
  blocks are omitted with a warning count. Summary/system lines without a message are skipped
  with a warning. Anything else (bad JSON, non-object line, unknown message role, oversize)
  **refuses the whole file** — no partial bundle is produced.
- **Output**: the existing versioned `TaskBundle` (`packages/shared/src/task-bundle.ts`,
  `source.kind = "claude-code"`), built with `buildTaskBundle` so the existing redaction
  applies. The Host's existing `importTaskBundle` → imported-history `session/create` path is
  what turns a bundle into a real Orvlet session; this slice does not add a second persistence
  path. A converted bundle must round-trip `parseTaskBundle`.
- **Idempotency**: each converted session carries a deterministic dedupe key
  (`claude-code:<sessionId>:<contentHash>`, hash over the canonical redacted entries).
  `planClaudeCodeSessionImport(files, alreadyImportedKeys)` is pure: it returns bundles to
  import, keys skipped as already imported, and per-file refusals. Re-planning the same corpus
  with the first run's keys yields zero new bundles. The planner never mutates its inputs, so
  source texts stay byte-identical by construction (proven by test).
- **Limits**: at most 200 files, 20 MiB total input text, 5,000 entries per session
  (the task-bundle cap); exceeding any limit refuses that file (or the batch for file count).

## Second slice: Host discovery + staging (no UI)

Owner: `packages/services/src/orvlet-agent/claudeCodeSessionDiscovery.ts`, beside
`claudeDataExportImport.ts`. It is the only new file-system reader; the pure converter in
`packages/shared` stays IO-free. Nothing here creates a session, writes a file, or registers a
preview token — staging produces a plan the wizard will later preview and the existing
`importTaskBundle` path will commit.

- **Discovery (read-only)**: `discoverClaudeCodeSessions(roots)` takes candidate roots
  (default helper: `~/.claude/projects`) and lists `*.jsonl` session files under them with
  absolute path, root-relative path, project slug (first path segment, when present), size in
  bytes, and mtime. It uses only directory listing and `stat`: it never opens file content,
  never parses, and never mutates anything (no writes, no touch). Symlinked files and
  directories are skipped, results are sorted by path for determinism, and a missing root is
  reported in `missingRoots` instead of throwing — other roots still resolve. A root that is
  itself a `*.jsonl` file counts as one discovered session.
- **Staging planner (single parse read, byte-identity proof)**:
  `stageClaudeCodeSessionFiles(paths, { alreadyImportedKeys, now })` reads each chosen file's
  bytes once for parsing, SHA-256 hashes those bytes (`sha256Before`), runs the existing pure
  `planClaudeCodeSessionImport` over the decoded text, then re-reads the file solely to hash
  it (`sha256After`) — the verification read is never parsed. `sourceByteIdentical` is true
  only when both hashes and the byte length match; if a source changed while staging, that
  file is refused ("changed while staging") and contributes zero staged bundles, so a plan
  is never handed out for bytes the user no longer has. The staging result carries the pure
  plan (bundles, per-file refusals, dedupe keys) plus `newDedupeKeys`; staging the same file
  again with the first run's keys yields zero new bundles and lists the key as skipped.
  Staging writes nothing: no copies, no sidecar, no session.
- **Failure semantics**: an unreadable or malformed chosen file yields a per-file refusal and
  zero staged bundles for that file (the whole-file refusal of the first slice); other files
  in the same staging call still stage. Discovery never throws for a missing root; staging
  throws only for a non-absolute input path (a caller bug, not user data).

## Third slice: wizard UI + apply + native open

Owners: shared contract `packages/shared/src/claude-code-session-import-wizard.ts` (zod
schemas, IO-free), Host owner `packages/services/src/orvlet-agent/claudeCodeSessionImportWizard.ts`
(beside `claudeDataExportImport.ts`), Settings surface
`packages/ui/src/settings/ConversationImportWizard.tsx` mounted in Settings → Migration.

- **Service surface (optional `IOrvletTaskService` methods, mirroring the Claude export
  trio)**: `discoverClaudeCodeSessions`, `stageClaudeCodeSessionImport`,
  `applyClaudeCodeSessionImport`, `releaseClaudeCodeSessionImport`. All take the target
  workspace (`workspacePath`, optional `workspaceIdentity`); a non-absolute or
  identity-mismatched target is refused ("choose an open local project"), reusing the
  import-workspace lease admission of the export path. Discovery roots are Host-chosen
  (`defaultClaudeCodeProjectRoots()`, injectable only by the adapter for tests) — the
  renderer never supplies roots or file contents.
- **Preview (stage)**: staging the user's selected paths (1–200, absolute) runs the
  second-slice staging per file and returns a tokened preview (15-minute expiry, at most
  two live previews) whose rows carry, per file: bundle count (0 or 1), entry count and
  title when converted, redaction count (`bundle.redaction.count`), warnings, the
  whole-file refusal when refused, `skipped` when a previous apply already imported that
  dedupe key, and `sourceByteIdentical`. Staging creates nothing (second-slice guarantee).
- **Apply (commit)**: `apply` takes the token plus the dedupe keys the user confirmed and
  writes each staged bundle through the **existing** `importTaskBundle` owner
  (`importTaskBundleOwned` in the task-service adapter) only — no second persistence path.
  A succeeded key is recorded before any later bundle in the same call, retrying a partial
  apply never duplicates a task, and the owner keeps applied dedupe keys for its lifetime
  so a second stage+apply in the same Host yields zero new bundles. No model, mode or
  setting comes from the file; an optional window-default model may be passed exactly as
  with `importTaskBundle`.
- **Wizard surface**: the Settings card lists discovered sessions (file, project slug,
  size, modified time) with per-file checkboxes, stages the selected files into the
  per-file preview above (bundle count, refusals, redaction note), and enables the Import
  button only after the user ticks the explicit confirmation checkbox — discovery and
  preview never import. Results list each created task with an Open action. Closing or
  clearing releases the preview token.
- **Native open/search/continue**: an applied bundle is a real imported-history session,
  so re-opening (`getTaskSnapshot`), task-list search (the title the bundle derived from
  the first user message is indexed like any task title) and continuing (`sendPrompt`
  appends to the same task) are the existing task-service paths, proven by the
  services-level test below.

## Fourth slice: real-corpus run (counts-only receipt)

Owner: runner `scripts/conversation-import-real-corpus-row1623.ts` plus the gated
services test `packages/services/test/claudeCodeSessionImportRealCorpus.test.ts`. This slice
adds no product behavior; it executes the existing discover → stage → preview → apply →
open → continue pipeline once against a real Claude Code session file from the local Mac and
records a counts-only receipt under
`docs/parity-workstreams/receipts/conversation-import-real-corpus-2026-10-19/`.

- **Discovery roots only**: candidate files are located solely through
  `defaultClaudeCodeProjectRoots()` (`~/.claude/projects`) and
  `discoverClaudeCodeSessions` (stat-only). If no real session files exist, that absence is
  the finding and the receipt records it; no corpus is fabricated.
- **Originals are never operated on**: an original is only read to copy it and to SHA-256
  hash it before and after the run (byte-identity proof). Small candidates (16 KiB–512 KiB,
  ascending size, at most 25) are copied one at a time into isolated temp fixture homes;
  a copy that the staging planner refuses — or that converts without carrying both a user
  and an assistant entry — is deleted and counted, and exactly one converted copy that
  carries a real exchange proceeds to preview/apply. Every parse, import, open and continue operation runs on
  the copy inside an isolated temp task store (`setDataBaseDir` + temp `TaskIndexRepo`);
  the fixture home is deleted after the run.
- **Nativeness proof**: the gated test drives the real task-service adapter with the same
  fake agent-service boundary as `claudeCodeSessionImportApply.test.ts`. Continuation uses
  a synthetic prompt written by the test, never original content. The test asserts only
  counts: staged entries, import-message count at the fake boundary, re-opened message
  count equality, +1 after continue, zero new tasks on a second stage, and copy hashes
  identical before/after. Original message text and titles are never asserted on, logged,
  or copied into the receipt.
- **Receipt (counts only)**: file count, byte sizes, source and copy SHA-256 before/after,
  bundle/message/attachment counts, carried vs not-carried counts (bundle entry kinds vs
  converter warning categories, mapped to fixed keys), refusal counts, redaction count,
  test pass/fail counts, and per-phase timings. No message text, titles, excerpts, session
  IDs, file names, project slugs, or paths beyond the standard root shape
  (`~/.claude/projects`). The converter has no attachment channel, so attachments carried
  is 0 and any image/attachment blocks fall under the unsupported-blocks not-carried count.
- **Gating**: without `ORVLET_REAL_CORPUS_PROJECTS` the test skips itself, so ordinary
  suites never read a real home directory. A skipped run is reported as skipped, never as
  a pass. Electron click-through of the Settings wizard is not covered here; Codex and
  ZCode sources remain untouched.

## Fifth slice: Electron click-through fixture + Codex/ZCode gap analysis

### Electron click-through (code only; run separately)

Owner: `tests/fixtures/conversation-import-wizard-real-app.row1623.mjs` (+ `-helpers.mjs`),
following the rows 1610/1612 real-app fixture patterns (fresh `createAcpHome` home, scripted
loopback model via `startFakeModel`, `launchDesktop`/`quitDesktop` from
`desktop-acceptance-helpers.mjs`). It is an acceptance fixture for a later solo Electron run,
not a unit test; authoring it here does not execute Electron.

- **Corpus (synthetic only)**: before launch the fixture plants two authored files under the
  fixture home's `.claude/projects/-fixture-proj/` — one convertible session (user +
  assistant text, one inert `tool_use`, one omitted `tool_result`, and one token-shaped
  synthetic secret the bundle redaction must replace) and one malformed file (a non-JSON
  line). No real transcript is read, copied, or logged anywhere; the receipt records check
  names, counts and SHA-256 hashes only, never message text.
- **Path driven (public surfaces only)**: Settings → Migration → the wizard card —
  `conversation-import-discover` lists exactly the two planted files, `…-stage` produces the
  per-file preview (converted: 1 bundle, entry count, redaction count > 0, source unchanged;
  malformed: whole-file refusal), the Import button stays disabled until
  `conversation-import-confirm` is ticked, and apply shows `conversation-import-created`.
  Back in the task list the imported task opens with its messages visible and the synthetic
  secret absent; a composer prompt then continues that same task against the scripted fake
  model (native continue). A second discover + stage in the same run shows the converted
  file as already-imported/skipped with zero bundles ready.
- **Byte-identity**: the fixture hashes both planted files independently before and after
  the whole run; any change fails the run. The malformed file must never produce a task.
- **Honest limits**: source (unpackaged) Electron; discovery relies on the Host's
  home-directory resolution following the fixture `HOME` (`defaultClaudeCodeProjectRoots`);
  the scripted model proves the continue path, not model quality. (Superseded by the eighth
  slice: Settings now passes `onOpenTask`, so the wizard's Open task action renders.)

### Codex source: gap analysis (not implemented)

Verdict from repo-local evidence: the Codex rollout **file content format** is already
documented and implemented, but wizard discovery/staging equivalence is **not** buildable
from this repo today, so no Codex wizard source is added and no format is invented.

What exists (content grammar, single user-chosen file):

- `specs/task-bundles.md` ("Codex session (rollout `.jsonl`)") documents the record shapes:
  `{timestamp, type, payload}` with `session_meta`/`response_item`/`event_msg`/
  `turn_context`, plus an older bare form; injected-context and `developer` messages are
  left out; tool calls become inert entries.
- `packages/shared/src/task-bundle-converters.ts` implements `convertCodexSession`
  (`source.kind = "codex"` is already a valid `TaskBundle` source), proven on the synthetic
  fixture `packages/services/test/fixtures/task-import/codex-rollout.jsonl` by
  `packages/services/test/taskBundle.test.ts`. It is reachable today through the user-chosen
  file flows (`readTaskImportFile`: Import task dialog and the CLI import handler).
- `~/.codex` as the Codex config home (and `$CODEX_HOME`) is established in-repo
  (`agentLauncherFiles.ts`, `specs/agent-launchers.md`) — for `config.toml`, skills and
  prompts only.

What is missing (each blocks faithful wizard equivalence):

1. **On-disk session-store layout.** No file in this repo records where Codex stores
   rollout sessions on disk (directory tree under the config home, file naming, which
   files are sessions versus logs/state). Discovery equivalence needs exactly that layout,
   from a primary source; it must not be guessed from the content grammar, and the existing
   converter contract explicitly never scans `~/.codex` ("Orvlet never scans or writes
   `~/.claude` or `~/.codex` for this feature").
2. **Fail-closed, idempotent planning.** The wizard's acceptance is whole-file refusal on
   any malformed line plus a deterministic dedupe key (Claude: per-file `sessionId` +
   content hash). The existing Codex converter is deliberately lenient single-file import:
   unparsable lines are skipped and counted as warnings, entries are truncated at the cap,
   and it derives no session identity or dedupe key (it reads `meta.cwd` only; a
   `session_meta` `payload.id` appears in the fixture but no owner consumes it as an
   import identity). Reusing it as-is behind the wizard would silently import partial
   sessions — the opposite of the row's refusal guarantee.
3. **A provenance-honest preview contract for a second source.** The wizard contract
   (`claude-code-session-import-wizard.ts`), preview rows and Settings card are
   Claude-named end to end; a Codex source needs its own source-labelled discovery,
   staging and refusal reporting rather than being folded into Claude-named rows.

Where it would plug in, once (1) is documented from a primary source and a synthetic
on-disk corpus can be planted without touching a real `~/.codex`:

- a pure strict planner in `packages/shared` beside `claude-code-session-import.ts`,
  reusing the documented rollout grammar from `task-bundle-converters.ts` but refusing
  whole files on malformed lines and minting `codex:<sessionId>:<contentHash>` dedupe
  keys from the `session_meta` identity;
- a stat-only discovery + byte-identity staging owner in
  `packages/services/src/orvlet-agent/` beside `claudeCodeSessionDiscovery.ts`, rooted at
  the documented session-store layout under `$CODEX_HOME`/`~/.codex`;
- a source-labelled wizard contract + service trio mirroring the Claude one, applying
  through the same existing `importTaskBundle` owner — still no second persistence path.

BYOK note: nothing in-repo describes a distinct on-disk format for Codex runs against a
user-supplied key/provider (the agent-launcher Codex profile writes only `config.toml`
provider settings); if such runs write the same rollouts, they are the same missing-layout
question, not a separate format to invent.

### Legacy ZCode source: honestly absent (fail-closed)

No on-disk layout for the legacy ZCode Agent exists in this repo and none is guessed. The
wizard offers only the Claude Code source it can actually discover (its card is titled
"Import Claude Code sessions" and the Host without the wizard methods reports "This Host
does not support Claude Code session import"); there is no ZCode source selector, no
placeholder entry, and no silent fallback that would present another format as importable.
That absence is the fail-closed behavior until a real layout and fixture corpus exist.

### Hygiene: dev data home must not default into the checkout

`mise.toml`'s `dev` task baked `ORVLET_DATA_BASE_DIR = "{{env.HOME}}/.orvlet-dev-home"`, so
the dev data home followed whatever `HOME` the invoking environment happened to carry —
including harness-set homes inside the checkout (observed as `node_modules/.orvlet-dev-home`,
git-ignored under `node_modules/`). The default is now resolved by
`scripts/dev-desktop-data-home.mjs`: an explicit non-empty `ORVLET_DATA_BASE_DIR` always
wins unchanged; otherwise the dev data base is `orvlet-dev-home` under the OS temp
directory (`node:os` `tmpdir()`), outside any checkout. `scripts/dev-desktop-env.mjs`
applies it only under its `--isolated-home` flag (used by the mise `dev` task); a plain
`pnpm dev:desktop` keeps the ordinary home-directory default. Existing data directories
are not moved or deleted by this change.

## Sixth slice: Codex and legacy ZCode sources + onboarding entry point

This slice closes the fifth slice's gaps from primary sources; the gap analysis above is kept
as the record of why nothing was guessed then.

### Primary sources for the on-disk layouts

- **Codex** (openai/codex at `e1b9c9457ceca75a99b034a5df39ac48c3998d15`, `codex-rs/rollout`):
  `SESSIONS_SUBDIR = "sessions"` and `ARCHIVED_SESSIONS_SUBDIR = "archived_sessions"` under the
  Codex home (`$CODEX_HOME`, default `~/.codex`); the list module documents the layout
  `sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<uuid>.jsonl`; `rollout_file_name.rs` parses
  `rollout-<timestamp>-<threadId>[_<rolloutId>].jsonl`; `compression.rs` also stores
  `.jsonl.zst` compressed rollouts. The record grammar is the one `specs/task-bundles.md`
  already documents.
- **Legacy ZCode Agent** (zai-org/ZCode at `3c5b227649371507ddc4eb46ac5133afe6db1cab`,
  Apache-2.0: `docs/migration/legacy-session-restore-skill.md`,
  `docs/restore-legacy-sessions-official-plugin.md`, the restore plugin's
  `restore-conversation.mjs`): one task snapshot per file at
  `~/.zcode/v2/sessions/<workspaceHash>/<taskId>.json` (upstream backs them up to
  `~/.zcode-bak/v2/sessions`; `<taskId>.deleted.json` are deleted tasks), shaped
  `{ meta: { taskId, title, workspacePath, provider, model, mode, ... }, messages: [{ role,
  content, timestamp, thought?, tools?[], parts?[] }] }`. Current ZCode keeps live sessions in
  SQLite (`~/.zcode/cli/db/db.sqlite`); that store is not a legacy source and is not read.
  No ZCode install exists on the development Mac; the layout comes from those files only.

### Behavior

- **Source selector**: the wizard card is "Import conversations" with three sources —
  Claude Code (default in Settings), Codex, ZCode (legacy agent) — as a radio group
  (`conversation-import-source-<id>`). (Row 3197 adds Pi as a fourth source; see "Pi source"
  below.) Switching source releases any staged preview and
  clears discovery. Every other tool has no source and stays refused by absence.
- **Contract**: `discover` and `stage` take an optional `source`
  (`claude-code` | `codex` | `zcode`; absent = Claude Code, so existing callers are unchanged);
  the discovery and preview echo it. Method names keep their first-slice Claude names; the
  source field labels the rows. `apply`/`release` are unchanged: dedupe keys are
  source-prefixed (`codex:<sessionId>:<hash>`, `zcode:<taskId>:<hash>`), so one applied-key
  set serves every source and a second stage of any source yields zero new bundles.
- **Discovery (stat-only, Host-chosen roots)**: Codex lists `rollout-*.jsonl` under
  `$CODEX_HOME/sessions` and `$CODEX_HOME/archived_sessions` (an absolute `CODEX_HOME`, else
  `~/.codex`); `.jsonl.zst` rollouts are counted as `unsupportedFiles` and shown as "N
  compressed file(s) not supported", never listed or opened. ZCode lists `*.json` except
  `*.deleted.json` under `~/.zcode/v2/sessions` and `~/.zcode-bak/v2/sessions`; the
  `<workspaceHash>` folder is shown as the project label. Missing roots are reported as
  before; symlinks are skipped.
- **Strict planners** (`packages/shared/src/conversation-import-sources.ts`, pure):
  - Codex: every non-blank line must be a JSON object (else whole-file refusal); a
    `session_meta` `payload.id` (or the older bare first-line meta `id`) is required as the
    session identity; a message over the text limit refuses the file; a converted session
    reaching the 5,000-entry cap is refused rather than truncated. Entry mapping reuses
    `convertCodexSession` (injected context and developer messages left out, tool calls
    inert); reasoning, tool results, and event/context records are omitted and counted.
  - ZCode: the file must be one JSON object with `meta` and `messages[]`; the identity is
    `meta.taskId`, else the `<taskId>.json` file name (as upstream's restore tooling does);
    a message with a role other than `user`/`assistant`, a non-string `content`, or a
    malformed `tools` list refuses the whole file. Visible text is `content` (or assistant
    `parts[].content` when `content` is empty); `thought` is omitted and counted; tools become
    inert entries. `meta.model`/`provider`/`mode` are never carried (counted as a warning).
  - Both build the existing `TaskBundle` (`source.kind` `codex` / `zcode`; `zcode` is added to
    the bundle's source kinds) through `buildTaskBundle`, so redaction applies, and both go
    through the same byte-identity staging (read once, re-hash) and the same
    `importTaskBundle` owner. No second persistence path.
- **Onboarding entry point**: the import dialog (first launch "Migration Guide", and Settings →
  Data & storage → Import…) gains a **Conversations** step after Sessions. It hosts the same
  `ConversationImportWizardSection`, opened on Codex (the Sessions step already covers Claude
  Code per workspace; Claude Code stays selectable). The step imports only through its own
  explicit confirm + Import, never from the dialog's final Migration step; its footer only
  moves between steps. (Sixth slice: the Sessions step's legacy Claude path and the wizard did
  not share dedupe keys. The seventh slice's ledger closes that.)

## Seventh slice: compressed Codex rollouts, the current ZCode database, one ledger

This slice supersedes three sixth-slice limits: `.jsonl.zst` rollouts were only counted, the
current ZCode SQLite store was not read, and the onboarding Sessions step and the wizard kept
separate dedupe records.

### Codex `.jsonl.zst` rollouts

- Decoder: Node's built-in `zlib.zstdDecompressSync` (Node 22.15+/23.8+; the desktop Host runs
  in Electron 41's Node 24.14, the CLI on Node 26). No dependency is added. When the runtime
  has no decoder, discovery falls back to the sixth-slice behaviour (counted as unsupported,
  never listed).
- With a decoder, discovery lists `rollout-*.jsonl.zst` beside `rollout-*.jsonl` (still
  stat-only). Staging reads the compressed bytes once, hashes them, decompresses **in memory**
  with `maxOutputLength` = the 20 MiB import limit, and plans the text with the same strict
  Codex planner. A larger or corrupt stream refuses the whole file. Nothing decompressed is
  ever written to disk, and the source bytes are re-hashed as before.

### Current ZCode CLI database

Primary source: zai-org/ZCode at `3c5b227649371507ddc4eb46ac5133afe6db1cab`,
`apps/zcode-cli/packages/adapters/src/storage/session-store/` (`paths.ts`: default
`~/.zcode/cli/db/db.sqlite`; `migrations.ts` 0001–0023: tables `session`, `message`, `part`,
with `parent_id`, `time_deleted` and `sequence` columns added by later migrations; `rows.ts`,
`codecs.ts`) and `apps/zcode-cli/packages/contracts/src/interfaces/session-store.port.ts`
(`MessageInfo` user/assistant, `MessagePart` text/reasoning/tool/file/step/timeline/…).
Upstream's usage guide (`apps/zcode-cli/docs/usage/06-sessions.md`) says the schema is an
implementation detail, that analysis must use a read-only connection, and that a copy must
include the WAL. Orvlet follows that:

- **Discovery**: the ZCode source's roots are the two legacy snapshot folders plus the database
  file. The database is listed by `stat` only, like any session file.
- **Read through a private copy** (`packages/services/src/orvlet-agent/zcodeSessionDatabase.ts`):
  the database's main file and `-wal` file are read once and hashed, written (0600) to a fresh
  temp folder, and only that copy is opened with `node:sqlite`. The copy is deleted after the
  read. The source files are re-hashed. If they changed (a running ZCode wrote meanwhile),
  every row is refused with "changed while it was being read" and nothing is staged. The source
  database is never opened, so no lock, `-shm` or checkpoint touches it.
- **Schema check, fail closed**: `session` (`id`, `title`, `directory`, `parent_id`,
  `time_created`, `time_updated`), `message` (`id`, `session_id`, `time_created`, `data`) and
  `part` (`id`, `message_id`, `session_id`, `time_created`, `data`) must exist. Anything else is
  refused as "a schema this version of Orvlet does not recognize". `sequence` and
  `time_deleted` are used when present.
- **Which sessions**: top-level sessions (`parent_id is null`) that are not soft-deleted, newest
  `time_updated` first. Child (subagent and fork) sessions and deleted sessions are counted in a
  warning, never imported. Messages and parts are read in the store's order
  (`sequence`, `time_created`, `id`).
- **Rows in the preview**: the wizard stages a database path only when it is a Host-chosen
  ZCode root. It turns one database into one preview row per session (`path`
  `<db>#<sessionId>`, file name `db.sqlite#<sessionId>`). The preview's 200-row limit holds;
  sessions beyond it are reported as `moreSessions` ("import these, then preview again").
- **Strict conversion** (`convertZcodeDatabaseSessionStrict`, pure, in
  `packages/shared/src/conversation-import-sources.ts`): a message or part row that is not a
  JSON object, a role other than `user`/`assistant`, a text part without string text, a part
  without a type, or a limit overrun refuses the whole session. Visible text parts are kept and
  adjacent ones joined. Tool parts become inert tool entries (tool name, state title,
  completed/failed/unknown status). Synthetic or ignored text, synthetic user messages,
  reasoning, file attachments, tool results and step/timeline/compaction/other records are left
  out and counted. Model, provider and mode are never carried. The dedupe key is
  `zcode-db:<sessionId>:<hash>`, and the bundle is the existing `zcode` source kind. Apply
  uses the same `importTaskBundle` owner.
- The source label is now "ZCode" (legacy snapshots and the current database).

### One ledger for every import path

`packages/services/src/orvlet-agent/conversationImportLedger.ts`:
`{app config dir}/conversation-import/ledger-v1.json` (0600, atomic write under the file lock,
zod-validated). It holds one record per imported source session:
`{ identity, taskId, workspacePath, workspaceIdentity?, via, importedAt }`, where `identity` is
`<source>:<sessionId>` (`claude-code`, `codex`, `zcode`, `zcode-db`; a Claude Code session is
identified by its `<sessionId>.jsonl` file name, the id the Sessions step uses) and `via` is
`sessions-step` or `wizard`. It stores no message text, title or source path. An unreadable or
invalid file is left untouched; dedupe then falls back to the owner's memory, and imports still
work.

- **Wizard, stage**: a converted session is skipped (`skipped`, `skippedReason`) when its
  identity is in the ledger and the recorded task still exists in the task index (a deleted
  task's session may be imported again). It is also skipped when the identity was already
  imported or staged earlier in this preview. For Claude Code, the Sessions step's
  deterministic task id (`buildImportedClaudeTaskId(cwd, sessionId)`, under the session's
  unredacted `cwd`) counts too, so sessions imported before the ledger existed stay one task.
  This is identity dedupe. A session that grew after its import is reported as already imported,
  not imported again as a second task.
- **Wizard, apply**: the ledger is checked again just before each import. A session imported
  elsewhere since the preview gets "no second task was created". Every created task is recorded
  with `via: "wizard"`.
- **Onboarding Sessions step** (`importClaudeSessions`): a session whose ledger record came
  from the wizard, and whose task still exists, is skipped with reason `already_imported`
  ("Already imported as a task through Import conversations; no second task was created.").
  Its own re-imports keep reusing its deterministic task id as before. Every task it imports is
  recorded with `via: "sessions-step"`.
- The ledger survives Host restarts. This replaces the sixth slice's lifetime-only dedupe for
  every source.

## Pi source (row 3197)

The source selector gains **Pi** beside Claude Code, Codex and ZCode, and the welcome wizard uses
the same owner for its project import.

- **Roots**: `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions` (`specs/other-agent-usage.md`
  documents the same home and layout); discovery is stat-only and lists nested `*.jsonl` files.
- **Strict planner** (`convertPiSessionStrict`, `packages/shared/src/conversation-import-pi.ts`,
  pure): the first line must be a `session` record with an `id` and `cwd`; every later line must
  be a JSON object; `message` records with role `user` or `assistant` carry text blocks, thinking
  is omitted and counted, `toolCall` blocks become inert tool entries, `toolResult` messages and
  other records are omitted and counted. A malformed line, missing identity, unknown role,
  unsupported content layout or limit overrun refuses the whole file. The dedupe key is
  `pi:<sessionId>:<contentHash>`; the bundle source kind is `pi`; apply uses the same
  `importTaskBundle` owner and the shared ledger.
- The welcome wizard additionally caps each conversation at 200 messages (`specs/onboarding.md`,
  "Welcome wizard") before that same import owner runs.
- The general wizard's source selector and `packages/ui/test/conversationImportWizard.test.tsx`
  cover Pi alongside the other sources; the adapter's test-only `conversationImportSourceRoots`
  accepts `{ codex, pi, zcode }` so Host-chosen synthetic roots never read a real agent home.

## Not in this slice (honest remainder)

- ZCode: the layouts are verified against upstream sources and synthetic corpora only (no real
  ZCode data exists on the development Mac). The database reader accepts the column set above.
  A future upstream migration that renames those columns is refused, never guessed.
- Codex: the `$CODEX_HOME/state` SQLite index is not read (rollout files are the sessions).
- Real-corpus counts-only runs exist for Claude Code only; no real Codex/ZCode run is claimed
  (the development Mac has a `~/.codex/sessions` folder, which was not read for this slice).
- Branch/parent-pointer reconstruction, attachments, and tool-result bodies: omitted with
  warnings, never fabricated.
- Updating an already-imported task with messages a source session gained later is not
  offered; the grown session is reported as already imported.

## Verification

`packages/services/test/claudeCodeSessionImport.test.ts` (synthetic fixtures created for this
slice): conversion + `parseTaskBundle` round-trip + `taskBundleToImportMessages`, whole-file
refusal on malformed/partial lines with zero bundles, byte-identical sources, second-run
zero duplicates, redaction of a token-shaped secret, and limit refusals.

Second slice: `packages/services/test/claudeCodeSessionDiscovery.test.ts` plants a synthetic
on-disk corpus in a temp dir (never real `~/.claude` data): discovery finds exactly the planted
`*.jsonl` files with correct size/mtime and reports a missing root; staging leaves every source
byte-identical (independent SHA-256 compare of the on-disk files before and after); a malformed
file yields a refusal and zero staged bundles; a second staging run yields zero new bundles.

Third slice: `packages/services/test/claudeCodeSessionImportApply.test.ts` drives the real
task-service adapter over a synthetic temp corpus: discover → stage (per-file preview with a
malformed refusal and redaction count) → apply through `importTaskBundle` → re-open with
`getTaskSnapshot` (imported text present) → `listTaskList` search finds it → `sendPrompt`
appends to the same task — with every source hash-compared byte-identical afterwards and a
second stage+apply creating zero new tasks. `packages/ui/test/conversationImportWizard.test.tsx`
renders the Settings wizard from fakes: the discovery list renders, preview shows bundle
counts/redaction/refusals, and the Import button stays disabled until the explicit
confirmation checkbox is ticked (apply is never called before it).

Fourth slice: `pnpm exec tsx scripts/conversation-import-real-corpus-row1623.ts` stages one
real session copy and runs `packages/services/test/claudeCodeSessionImportRealCorpus.test.ts`
against it, writing the counts-only receipt named above. Without the runner's environment
the test skips; the three synthetic suites above remain the always-on gate.

Fifth slice: `tests/dev-desktop-data-home.test.mjs` proves the dev data-home default
(explicit `ORVLET_DATA_BASE_DIR` wins; otherwise the OS temp directory, never the checkout).
The Electron click-through is `tests/fixtures/conversation-import-wizard-real-app.row1623.mjs`,
run separately on a built desktop (solo, one display); it is not part of the always-on gate
and an unrun fixture is reported as unrun, never as a pass. No new Codex or ZCode behavior
ships in this slice (gap analysis above).

Sixth slice: `packages/services/test/conversationImportSources.row1623.test.ts` (synthetic
corpora authored in the test): strict Codex/ZCode conversion (identity, redaction, omission
counts, no carried settings, `parseTaskBundle` round trip), whole-file refusals, zero
duplicates on re-plan, discovery of the documented layouts (`$CODEX_HOME` honored, compressed
rollout counted, deleted snapshot skipped, missing backup root reported), and the wizard owner
staging + applying both sources with every planted file byte-identical. The UI wizard suite
adds the source selector; `packages/ui/test/onboardingFirstRun.test.ts` adds the Conversations
step. The Electron fixture adds Codex, ZCode and onboarding legs on synthetic corpora planted
under the fixture home (`CODEX_HOME` pinned there).

Seventh slice: `packages/services/test/conversationImportSeventhSlice.row1623.test.ts` (synthetic
corpora authored in the test). It covers a real zstd rollout made by Node's encoder (listed,
decompressed in memory, imported, redacted, nothing decompressed on disk) and a corrupt stream
refused whole. It covers a ZCode database built with the upstream columns and kept open so its
rows live only in the WAL: top-level sessions are read newest first, children and deleted
sessions are counted, a malformed session is refused, `moreSessions` is reported, a non-root
database path is never opened, and the database and WAL are byte-identical. An unknown schema
and a non-SQLite file are refused. The ledger keeps one task across a Host restart and a
session that grew, a deleted task's session may import again, Sessions-step records and the
legacy deterministic id are both honoured, an import between preview and apply creates no
second task, and the same session in two files is staged once.
`claudeCodeSessionImportApply.test.ts` adds the real adapter's Sessions-step path
(`importClaudeSessions`) skipping the wizard's session as `already_imported`, and a fresh adapter
on the same data dir skipping it in the wizard. The Electron fixture adds the compressed rollout,
the live-WAL database, and the Settings → Migration Claude list (the Sessions-step owner)
skipping the wizard's session, with the database and WAL hashed before and after.

Eighth slice (real-app Open, search and first launch). Settings → Migration passes the wizard an
`onOpenTask` handler that issues the shared open-task request (`requestOpenTaskForApproval` with
the wizard's workspace path and identity); `useOpenTaskFromSettingsRoute` leaves Settings for that
workspace's own tab and the shell selects the task through the normal selection path. Each created
result therefore shows **Open task** (`conversation-import-open-task`). The onboarding
Conversations step passes no handler (the dialog stays modal over the shell), so its results show
the created line only. The Electron fixture now opens the imported task with that button instead
of the task list, finds it by title through the command center's task search (⌘K), and adds a
first-launch leg on a second, fresh fixture profile whose `setting.json` lacks
`settingsSyncFirstRunPromptHandled`: the welcome dialog appears at launch, Migration Guide opens
the import steps, the Conversations step imports one synthetic Codex rollout after confirmation,
closing records the flag, and the imported task is listed. That profile seeds only the fixture
workspace as its last session so the wizard has a target; no real corpus is read.
