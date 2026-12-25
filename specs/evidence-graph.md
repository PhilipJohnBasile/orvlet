# Task evidence graph

Status: feature contract for parity row 1551 (`specs/local-project-opportunities.md`, row1551).
The authority model and readiness evaluator are `packages/shared/src/evidence-graph.ts`; this spec
adds the task projection, its Local Host owner and the desktop view.

## Goal

For one local task, show whether its declared checks have complete evidence for the workspace's
**current** revision, and show every piece of evidence with its authority, so a model's claim, a
source object's metadata and a deterministic receipt are never confused.

## Owners and data flow

The graph is a derived projection. It has no store, cache or write path of its own.

```text
repair receipts (agent session store, written by the Local Host TaskLoopManager)  ─┐
Git observation of the workspace (the producer the task loop records with)         ├─ projectTaskEvidence ─ readiness
project memory folder listing (MemoryService; the CLI memory store owns the files) ─┘
```

- `IEvidenceGraphService.getTaskEvidence({ taskId, workspacePath, workspaceIdentity? })`
  (`packages/services/src/evidence-graph/`), registered on the Local Host only (not on a desktop
  attached to a remote Host), channel `evidenceGraph`. It reads:
  - the task's repair receipts through `IOrvletAgentService.conversationRepairReceiptsV4` (newest
    256; `hasMore` is reported as unavailable history);
  - the current Git observation through the task loop's receipt port (`observeSource`: current
    branch commit, dirty state, staged and unstaged changes);
  - `IMemoryService.listProjectMemories()`; only the folder whose id ends in the CLI memory store's
    key suffix (`-` + the first 16 hex characters of SHA-256 of
    `workspaceIdentity?.trim() || resolve(workspacePath)`) belongs to this project. A listing
    failure leaves memory out; it never hides receipts.
- A remote workspace identity is refused ("Task evidence is built by the Host that owns the
  workspace…"). The method is admitted on a read-only task-window lease (it reads only).
- `projectTaskEvidence` (`packages/shared/src/evidence-graph-projection.ts`) is pure: the caller
  passes the receipts, the observation, the memory items and a SHA-256 function.

## Projection

Nodes (authority in brackets):

- `work:<taskId>` [verified source object]: the task record.
- `source:<revision>` [verified source object]: the workspace's current HEAD and dirty state.
- `blocker:uncommitted` [verified source object]: present when the workspace has uncommitted
  changes at the current revision; unresolved, so readiness is refused until they are committed.
- One `validation` node [deterministic receipt] per stage of every `checked` repair receipt of this
  task whose workspace key equals the task's (`workspaceIdentity?.trim() || workspacePath`).
  Receipts of another task or key are counted in `foreignReceipts` and left out; equal paths never
  merge. For each stage:
  - `check` = stage name; `status` passed → passed, failed or timed-out → failed, not-run →
    unjudged; `revision` = HEAD observed after the check.
  - `sha.executed` = the HEAD observed before and after the check, only when both agree.
    `sha.trustedValidated` = that revision only when the tree was clean before and after (HEAD
    does not describe uncommitted bytes). They are kept separate.
  - `logHash` = SHA-256 of the recorded output tail, only for a stage that ran.
  - `enumeration.verified` = the check ran on a clean tree with a known HEAD and an untruncated
    change list; `enumeration.complete` = the stage ran and its output was not truncated.
  - A later receipt of the same check `supersedes` the earlier one. Superseded receipts stay in
    the graph and the view; readiness ignores them.
- `memory:<file>` [model assertion]: every item file of the project's memory folder. Memory is
  written by a model; it never satisfies a check, whatever it says.

Edges: work depends on the source snapshot; receipts validate the work; memory derives from it.

Required checks are the stage names of the task's latest `started` repair receipt (its declared
check). With no declared check the result is not ready (`no_required_checks`): an empty
requirement is never "ready".

## Readiness

`evaluateReadiness` (unchanged rules, plus the two below) over the current HEAD: ready only when,
for every required check, the latest non-superseded deterministic receipt is for the current
revision, passed, has `sha.executed` and `sha.trustedValidated` equal to it, a log hash and a
verified, complete enumeration, and no unresolved blocker exists for the current revision. Model
assertions and source metadata that answer a check are reported as `unverified_authority`. The
result always says `authorizesTools: false`: the graph never admits a tool, changes a permission
or touches CommandInbox admission.

## Desktop view

Command palette → **Task evidence…** (active local task only; `ProjectAuthoringHost` opens
`TaskEvidenceDialog`, `packages/ui/src/task-evidence/`). It shows Ready or Not ready with each
blocker in plain words, the current revision and declared checks, then the nodes grouped as
Receipts, Source metadata and "Model assertions (not evidence)", each with its time; receipts show
revision, executed and trusted SHA, log hash and "superseded by a later receipt". **Refresh**
reads again. The dialog only reads.

## Verification

- `tests/evidence-graph.test.ts`: the authority model and readiness rules.
- `tests/evidence-graph-projection.row1551.test.ts`: schema-valid receipts → ready only with a
  passed clean current-revision receipt; executed versus trusted SHA (dirty tree, HEAD moved);
  stale after a new commit; no declared check; unrun stage; other task or identity on the same
  path left out; a model claim cannot satisfy a check.
- `packages/services/test/evidenceGraphService.row1551.test.ts`: the service with a real Git
  repository and the task loop's real observation port: ready, then an uncommitted change refuses,
  then a new commit makes the receipt stale; memory matched by key only; remote refused.
- `tests/fixtures/task-evidence-real-app.row1551.ts`: the unpackaged Electron app with an isolated
  profile and a scripted loopback model runs `/repair`, opens Task evidence from the command
  palette and checks the view against the receipts.

## Limits

- Evidence comes from repair receipts only; other receipt kinds are not projected yet.
- Git observations do not fingerprint untracked or dirty file bytes; a clean tree is required for
  a trusted revision.
- The view is a dialog of the active task; there is no graph editor and nothing is persisted.
