# Orvlet Brain: a local MCP server for project memory, scars and session checkpoints (rows 2960, 2961, 2971)

`scripts/brain-mcp/server.ts` is a local stdio MCP server, built to `scripts/brain-mcp/dist/server.mjs`
(`node scripts/build-brain-mcp.mjs`). The user adds it in Settings → MCP (or the CLI config) like any other server;
Orvlet bundles no server of its own, changes no tool approval and makes no network call except `brain_ingest_pr`, which reads GitHub only when it is called. Any model that can call
MCP tools can use it. It is the first caller of the pure cores `@orvlet/shared/project-brain`,
`@orvlet/shared/scar-memory` and `@orvlet/shared/agent-sessions` over `@orvlet/shared/graph-memory`
(`specs/graph-memory.md`, `specs/project-brain.md`, `specs/scar-memory.md`).

## Storage and cross-process concurrency

One graph snapshot file per workspace: `$ORVLET_BRAIN_FILE`, else `~/.orvlet/brain/<sha256(cwd)[0..32]>.json` (the
server's working directory is the workspace; a path alone is never a remote identity, and the file is local to this
Mac). Loaded when the server starts, reloaded before reads, and serialized across processes for every write tool via an
adjacent exclusive lockfile (`<brain-file>.lock`, created with `O_CREAT | O_EXCL`, mode `0600`, with bounded backoff and
stale-lock recovery for dead same-host PIDs or expired locks). Every write executes `acquire lock -> reload from disk ->
validate integrity -> mutate -> append audit -> atomic temp write + fsync + rename (mode 0600, folder 0700) -> release
lock`, so concurrent Brain MCP processes sharing one snapshot file never overwrite each other's graph or fork the
hash-chained audit log. Lock wait timeout defaults to `30000` ms (`ORVLET_BRAIN_LOCK_TIMEOUT_MS`, `0..300000`; `0` is
fail-fast). A corrupt or unknown-version file is left untouched and the server refuses to write until the user fixes or
deletes it. Nothing is sent anywhere.

## Lifecycle
The file is `{version: 2, graph, audit, restorePoints}`; every write tool appends an audit entry (`specs/memory-lifecycle.md`).

## Trust and owner-only canon authority

Every model-facing write comes from a tool call, so every model-written node is stored with `writer: "model"`:
unverified, whatever the model asked for (`specs/graph-memory.md`, "Trust rule"). Briefs and reminders mark unverified
items. Nothing here can satisfy a verification or readiness gate.

Canon governance tools (`brain_soul_publish` and `brain_soul_mount`) are gated behind explicit **owner-authority mode**.
By default (unprivileged model-facing mode), calls to `brain_soul_publish` and `brain_soul_mount` are refused with an
`isError` result without mutating the graph, and the refusal is recorded in the audit chain. Owner-authority mode is
enabled only when the server is explicitly launched with `--owner-authority` or `ORVLET_BRAIN_OWNER_AUTHORITY=1`
(or `true`).

## Tools

Reads are annotated read-only; writes are not. Inputs are JSON Schema; an invalid input is an `isError` result with the
reason, never a crash.

| Tool | Input | Result |
| --- | --- | --- |
| `brain_project_brief` | `project?` | The bounded project brief (`context`) and counts. Creates nothing. |
| `brain_project_create` | `name`, `description?` | The project id (stable from the name). |
| `brain_task_remember` | `project?`, `title`, `description?`, `status?`, `priority?`, `blocked_by?` | The task id. |
| `brain_task_status` | `task`, `status`, `note?` | The task. |
| `brain_decision_record` | `project?`, `title`, `rationale`, `supersedes?` | The decision id. |
| `brain_scar_record` | `mistake`, `cause`, `lesson`, `triggers[]`, `evidence[]` | The scar and whether it was new or a recurrence. Refused without evidence. |
| `brain_scar_recall` | `task` | Up to 3 scars as a re-check reminder. |
| `brain_scar_retire` | `scar`, `reason` | The retired scar. |
| `brain_session_start` | `project?`, `goal`, `refresh_workspace?` | The session id; the previous active session is paused; captures a baseline workspace marker when refreshed. |
| `brain_session_checkpoint` | `session?`, `summary`, `next_steps[]`, `files[]`, `open_questions[]`, `refresh_workspace?` | The checkpoint id and number, with a copied immutable workspace marker when refreshed. |
| `brain_session_resume` | `project?`, `refresh_workspace?`, `max_file_changes?` | The handoff brief: goal, latest checkpoint, next steps, open tasks, decisions in force, file/symbol diff since checkpoint, and `must_inspect_changed_state` when tracked files or symbols changed. |
| `brain_evidence_bundle` | `subject`, `query?`, `revision?`, `max_chars?` | The bounded evidence bundle around a node (`GraphMemory.evidenceBundle`): subject, blockers, current and verified evidence first, stale last, superseded claims left out, with the policy line. |
| `brain_forget` | `id`, `reason?` | Forgets one memory and what hangs only on it; audited; verified evidence is refused. |
| `brain_restore_point` | `label` | A checksummed restore point of the whole brain (newest 10 kept). |
| `brain_as_of` | `time`, `project?` | The project brief as it was at a time, from the latest restore point at or before it. |
| `brain_audit_verify` | none | Whether the hash-chained audit log is intact. |
| `brain_audit_recent` | `limit?` | The latest audit entries. |
| `brain_soul_publish` | `soul`, `title?`, `version`, `canon` | Publishes an immutable versioned judgment canon (`specs/soul-canons.md`). Requires owner-authority mode (`--owner-authority` or `ORVLET_BRAIN_OWNER_AUTHORITY=1`). |
| `brain_soul_mount` | `project?`, `session?`, `soul`, `version?`, `required?`, `priority?` | Mounts a soul on the project or overrides it for a specific work session. Requires owner-authority mode (`--owner-authority` or `ORVLET_BRAIN_OWNER_AUTHORITY=1`). |
| `brain_soul_evaluate` | `project?`, `session?`, `session_overrides?`, `subject`, `candidate_revision?`, `candidate_revision_kind?`, `gate_id?`, `resume_from_evaluation_id?`, `results[]` | Scores work against the mounted souls (with optional session overrides and candidate-revision binding); an evidence-required pass without matching verified evidence counts as unknown. |
| `brain_soul_compare_versions` | `from`, `to` | Structural, module/tenet, criterion, threshold, and digest diff between two soul versions (`slug@version`). |
| `brain_soul_retention_report` | `baseline`, `candidate`, `minimum_retention?` | Compares baseline vs candidate persisted `SoulEvaluation` ids (single or corpus arrays) on identical soul digests for regression gating. |
| `brain_pack_list` | none | The built-in judgment packs and whether each is loaded (`specs/judgment-packs.md`). |
| `brain_pack_load` | `pack`, `project?`, `mount?` | Loads a pack's soul version and mounts it on the project (idempotent). |
| `brain_ingest_pr` | `repository`, `number` | Reads a GitHub pull request, comments, reviews and CI runs through `gh` (read-only) as verified evidence at the head, with a completeness receipt (`specs/github-evidence.md`). The only network call. |
| `brain_workspace_snapshot` | `project?`, `include_hidden?` | Snapshot of the workspace folder (hashes, languages, symbols); says when the listing is incomplete (`specs/workspace-snapshots.md`). |
| `brain_workspace_diff` | `project?`, `from?`, `to?` | Files and symbols added, removed, changed between two snapshots; fails closed, never "no change" for an incomplete comparison. |
| `brain_readiness` | `subject`, `revision` | Whether the subject is ready for that exact revision (`specs/revision-readiness.md`). Always fails closed for what a model wrote: its statements are unverified. |

`project` defaults to the workspace's project, created on first use from the folder name.

## Sessions (`@orvlet/shared/agent-sessions`)

A `WorkSession` (goal, status active/paused/done) belongs to a project (`HAS_SESSION`; the newest active one is
`CURRENT_SESSION`). A `SessionCheckpoint` (numbered, summary, next steps, files, open questions) is chained to the
session (`HAS_CHECKPOINT`) and to the previous checkpoint (`PREVIOUS`). Checkpoints are immutable. The handoff brief is
rebuilt from the graph, so a new process or a new task continues from the last checkpoint.

## Acceptance

`tests/agent-sessions.row2961.test.ts` (pure rules) and `tests/fixtures/brain-mcp-real-app.row2971.mjs`: the source
Electron app with the server configured, a real agent over stdio and a scripted model. Task 1 starts a session, records a
task and a decision, records a scar after a failing Bash call and writes a checkpoint. The server process is then
restarted (a second task in a new app launch on the same files). Task 2 resumes from the checkpoint, the brief shows the
task and decision, and a scar recall for a similar request returns the lesson, unverified.
