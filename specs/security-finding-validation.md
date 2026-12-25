# Threat-model-driven security finding validation

## Goal

`security_scan` (`specs/security-scan.md`) finds leads: a regex hit is a reason to look, never
proof. This feature turns a lead or a model's suspicion into evidence the user can trust and share:

1. an **editable threat model** in the workspace says what is attacked, from where, and how a
   reproduction is recognized;
2. **reachability** is traced from the threat's entry point to the suspected code;
3. the finding is **validated in an isolated, owned copy** of the repository at a pinned revision:
   the threat model's reproduction command runs there under the command sandbox with no network;
4. a **patch** is proposed, **retested** in a fresh copy with the patch applied, **reviewed by the
   user**, and the repair is **verified** at the revision where the user committed it;
5. findings are **exchanged as SARIF 2.1.0** (export and import), bound to the Git revision.

Each step leaves its own record. A model finding, a scanner lead, a reproduced issue, a patch that
passed its retest, a patch the user approved and a verified repair are separate states with separate
evidence, and nothing moves a finding to a later state without that evidence. Everything is local:
no upload, no advisory download, no automatic disclosure, no automatic patch application, no
publishing.

## Files

Both files are ordinary JSON files in the workspace, so the user can read, edit, review and commit
them like code. Each must resolve (after symbolic links) inside the workspace and must not be a file
that may contain secrets (`specs/tool-approvals.md`).

### Threat model (default `.orvlet/threat-model.json`)

```json
{
  "version": 1,
  "system": "Synthetic download service",
  "assets": [{ "id": "flag", "description": "secret/flag.txt must never be served" }],
  "entryPoints": [{ "id": "http", "file": "app/server.mjs", "symbol": "handleRequest", "trust": "untrusted" }],
  "trustBoundaries": [{ "id": "public-dir", "description": "Only files below public/ may be served" }],
  "threats": [{
    "id": "T1",
    "title": "Download path traversal",
    "category": "CWE-22",
    "entryPoint": "http",
    "sink": { "file": "app/server.mjs", "symbol": "readDownload" },
    "assets": ["flag"],
    "preconditions": ["The attacker controls the file query parameter"],
    "reproduction": {
      "command": ["node", "poc/download.mjs"],
      "reproducedWhen": { "exitCode": 0, "outputIncludes": "LEAKED" },
      "timeoutSeconds": 60
    },
    "regression": { "command": ["node", "tests/run.mjs"], "timeoutSeconds": 60 }
  }]
}
```

- Ids are 1–64 characters of letters, digits, `.`, `_` and `-`, unique within their list. A threat's
  `entryPoint` names an entry point and `assets` name assets of the same file.
- `reproduction.command` and `regression.command` are argument vectors (no shell), 1–32 items. The
  program is a bare name found on `PATH` (for example `node`, `python3`) or a relative path inside the
  copy; absolute paths and `..` are refused. A reproduction is **reproduced** only when the exit code
  equals `reproducedWhen.exitCode` (default 0) **and** the combined output contains
  `reproducedWhen.outputIncludes` (1–200 characters, required), so a crash or a plain test failure
  never counts. A regression passes with exit code 0. Timeouts are 1–300 seconds (default 60).
- The threat model is data. Text in it (or anywhere in the repository) never widens what a run may
  do: every run gets the same sandbox, no network and a disposable copy, whatever the file says.
- At most 100 threats, 100 entry points, 100 assets and 100 trust boundaries; at most 256 KiB.
- `security_trace` checks the file and reports every problem with its JSON path. The file is created
  and changed with the normal Write and Edit tools (and their approvals) or by hand.

### Findings ledger (default `.orvlet/security-findings.json`)

`{ "version": 1, "findings": [ … ] }`, at most 1,000 findings and 8 MiB. A finding:

| Field | Meaning |
| --- | --- |
| `id` | `F-` and 12 hex digits: SHA-256 of threat id, file, line, revision and origin. Stable, so recording the same finding twice is refused. |
| `threatId` | The threat it is bound to (must exist in the threat model when recorded). |
| `title`, `message` | Short description (from the recorder, as data). |
| `file`, `line` | Location relative to the repository root; the line must exist in that file at `revision`. |
| `revision` | Full 40-hex commit id the finding is bound to (`HEAD` or any commit-ish resolved when recording). |
| `blob` | Git blob id of `file` at `revision`. |
| `introducedIn` | Optional commit id where a history scan saw the line added. |
| `origin` | `model` (an agent's suspicion), `scanner` (a `security_scan` lead), `history` (a `security_history` lead), or `import` (from SARIF, or an entry the tools do not trust; see "Ledger integrity"). `user` exists only in older ledgers: a tool call cannot set it, so the model cannot label its own finding as user-reported. A user-reported issue is recorded as `model` and the user's provenance is their `security_review` `confirm`. |
| `rule`, `fingerprint` | Optional scanner rule and fingerprint. |
| `state` | See below. |
| `reachability` | The trace recorded with the finding (see "Reachability"). |
| `patch` | `{ sha256, content, proposedAt }` for the current proposal. |
| `validations[]` | Every run: `kind` (`reproduce`, `patch_retest`, `repair_verify`), `revision`, `patchSha256`, `command`, `exitCode`, `timedOut`, `reproduced`, `regression` (`exitCode`, `timedOut`, `passed`), `reviewedPatchPresent` (repair runs), `outputSha256`, `outputTail` (last 2,000 characters, secrets redacted), `durationMs`, `at`, `sandbox`. |
| `reviews[]` | The user's decisions: `decision`, `note`, `patchSha256`, `by: "user"`, `toolCallId` (the approved `security_review` call), `at`. |
| `importedState` | For imported findings, the state the SARIF file (or an untrusted ledger entry) claimed (never trusted as evidence). |
| `importedOrigin` | The origin an imported or untrusted entry claimed. |
| `unverified` | For an entry the tools did not trust: `reason` and the `patch`, `validations` and `reviews` it carried, kept for the user and never evidence. |
| `seal` | HMAC-SHA256 of the rest of the finding (see "Ledger integrity"). |

States and the only transitions:

| State | Reached by | Evidence |
| --- | --- | --- |
| `candidate` | `security_finding` `record`, or `import_sarif` | The recorder's claim (model, scanner, history, user or import). A regex hit or a model's statement stays here. |
| `reproduced` | `security_validate` mode `reproduce` at the finding's revision, oracle met | The run record. |
| `not_reproduced` | the same run, oracle not met | The run record. A later reproduction can still change it. |
| `dismissed` | `security_review` decision `dismiss` (note required) from `candidate`, `not_reproduced` or `reproduced` | The user's review. Dismissed findings stay in the ledger (a retained negative) and are exported with a SARIF suppression. |
| `patch_proposed` | `security_finding` `propose_patch` on a `reproduced` (or later, not yet verified) finding | The patch text and its hash. A new proposal replaces the old one and needs a new retest and review. |
| `patch_retested` | `security_validate` mode `patch`: the patch applied cleanly to a fresh copy, the reproduction was **not** reproduced and the regression passed | The run record with `patchSha256`. |
| `patch_reviewed` | `security_review` decision `approve_patch` of the retested patch (same hash) | The user's review. `reject_patch` returns the finding to `reproduced`. |
| `repair_verified` | `security_validate` mode `repair` at a later revision (the commit where the user applied the fix), oracle not met and regression passed | The run record, including whether the reviewed patch is present at that revision (`patch -R --dry-run`). |

### Ledger integrity

The ledger is an ordinary workspace file that any editor, and an agent's Write, Edit or Bash in Full
access, can change. Its states are therefore never trusted as written:

- **Seal.** Every finding the security tools write carries `seal`, an HMAC-SHA256 with a 32-byte
  per-user key in `~/.orvlet/cli/security-findings-seal.key` (created on first use, mode 0600, never
  overwritten) over the domain `orvlet-security-finding-v2`, the **binding** (the workspace identity
  and the ledger's workspace-relative path) and the rest of the finding (canonical JSON, keys
  sorted). The workspace identity is `workspaceIdentity?.trim()` or, without one, the real path of
  the workspace root (so `/var/...` and `/private/var/...` are one workspace). A sealed finding copied
  into another workspace's ledger, or into another ledger file of the same workspace, does not match
  its seal there. Seals of the first version (no binding) are never accepted: such findings are read
  as unverified candidates. The key file is Orvlet's private state (`specs/tool-approvals.md`): agent
  tools and agent commands can never read or write it, whatever the mode, rules or Full access, so
  only `security_finding`, `security_validate` and `security_review` can seal a finding. A review can
  only be written by `security_review`, which runs only after the user allowed that call
  (`alwaysAsk`, no always-allow, never the reviewer); the review keeps the call's `toolCallId`.
- **Head record.** Each ledger also has a head record kept outside the workspace, next to the key:
  `~/.orvlet/cli/security-findings-seal.key.head-<first 32 hex of SHA-256(identity NUL ledger path)>.json`
  (mode 0600, replaced atomically). Its name starts with the key's name, so it is private state under
  the same rules (file tools, the command sandbox's private file prefixes and name rules, and the
  private-state guard in Full access): agent tools and commands can neither read, write, create,
  remove nor rename it. It holds the binding, a write counter `sequence`, the sealed copy of every
  finding the tools last wrote, and an HMAC-SHA256 (domain `orvlet-security-ledger-head-v1`, same
  key) over all of it. Every tool write increments `sequence`, writes the head record first and then
  the file, which carries the same `sequence`. A head record that fails its HMAC, does not parse or
  names another binding is refused with an error ("damaged"); nothing is changed, and the user may
  move it aside to start a new record (the file is then checked as written, as below).
- **Evidence.** Each state must also be backed by the finding's own records: `reproduced` and
  `not_reproduced` by a reproduction at the finding's revision with that outcome; `dismissed` by a
  last review `dismiss`; the patch states by a reproduction, a stored patch whose hash matches its
  text, and for `patch_retested` a passing retest of that patch (`patchApplied: true`, not
  reproduced, regression not failed), for `patch_reviewed` also the user's `approve_patch` of that
  patch hash, and for `repair_verified` also a passing `repair_verify` of that patch at a later
  revision.
- **Revision.** Each finding's `revision` must be a commit in this repository (one read-only
  `git rev-list --no-walk --ignore-missing` over the ledger's revisions, falling back to one
  `rev-parse --verify` per revision). If Git cannot answer, the call fails and nothing is changed.
- **On every read** (every tool call, including `export_sarif`):
  - With a head record, Orvlet's copy is authoritative. A file whose `sequence` differs from the
    head's is reported as an older or replaced copy. A finding whose file copy differs from the
    head's copy is reported, saying whether the file held an earlier sealed copy (a rollback, for
    example an `approve_patch` the user later rejected) or a copy changed outside the tools; the
    head's copy is used. A finding in the head record but missing from the file (or a missing file)
    is reported as removed outside the security tools and restored from the head record. A finding
    in the file that the head record never held is an unverified candidate (below), even when its
    seal is valid.
  - Without a head record (a ledger the tools never wrote on this computer, or one whose record the
    user moved aside), the file's findings are checked as written.
  - In both cases a finding with a missing or wrong seal, a state its records do not back, or a
    revision that is not a commit in this repository is treated like an imported claim: state
    `candidate`, origin `import`, the claimed state and origin in `importedState` and
    `importedOrigin`, and its patch, validations and reviews moved to `unverified`.
  - The tool result names every difference (a `Ledger integrity:` note) and every finding read as
    unverified and why. The next ledger write stores the trusted view (restored findings included,
    unverified findings sealed as the candidates they are), so a finding is never silently lost. A
    file copy that differed from the head record is not kept; the note names the state it claimed.
    A SARIF export therefore never shows a forged or rolled-back state; the notes are in the tool
    result, not in the SARIF file.
- The key and head records are per user and computer. A ledger copied from another computer, user,
  workspace or ledger path, or written before these checks, is read as unverified candidates;
  exchange findings with SARIF and reproduce them. Moving or renaming the repository folder (without
  a session `workspaceIdentity`) changes the binding, so its findings become unverified candidates
  too. Two Orvlet processes writing the same ledger at the same moment are not coordinated beyond
  the atomic replacement of each file; the later head record wins and the other write is reported on
  the next read as a difference.

**Paths.** The threat model, ledger and SARIF paths, and a finding's `file`, are resolved against the
call's working directory and must lie inside the workspace: lexically, or after resolving symbolic
links of both the workspace root and the path (macOS reports `/private/var/...` folders as
`/var/...`, and the Bash working-directory policy may hand either form to later calls). The file is
then addressed below the workspace root as the session names it.

`security_review` decision `confirm` adds a review to a `candidate`, `reproduced` or
`not_reproduced` finding without changing its state. A reproduction at another revision than the
finding's (for example the commit before the defect was introduced) is recorded as evidence and
changes no state.

## Tools

All five are offered with the Full prompt profile only, need a file-system port and are hidden in
restricted runs (`specs/headless-cli.md`) and in research dots (`specs/dots.md`), like
`security_scan` and `security_baseline`.

### `security_trace({ threat_model?, threat_id?, revision?, file?, line? })` — read-only

Checks the threat model and traces, for each threat (or the one named), whether the sink can be
reached from the threat's entry point. With `file` and `line` it traces to the function that contains
that line instead of the threat's sink. It traces the working tree, or with `revision` the code at
that commit (one read-only `git grep` of the traceable files). Read-only, low risk, no approval,
allowed in plan mode.

**Reachability** is a static, name-based call graph of the workspace's JavaScript/TypeScript
(`.js .mjs .cjs .jsx .ts .tsx .mts .cts`) and Python files (the same folder skips, file count and size
limits as `security_scan`). Definitions are `function name(`, `name = (…) =>`/`function`,
`async`/plain class methods `name(…) {`, and Python `def name(`; a JavaScript body ends at its
matching brace and a Python body at the next line indented no deeper than the definition. An edge is
a call `name(` inside a body to a defined name. The result is the shortest chain from entry point to
sink (`symbol`, `file`, `line` per step), `reachable: false` when none exists, or `unknown` with the
reason when a symbol is not found. It is a lead too: dynamic dispatch, callbacks and imports under
another name are not modeled, so `reachable: false` does not prove safety and `true` does not prove
exploitability. Only a reproduction proves that.

### `security_history({ from?, to?, max_commits? })` — read-only

Scans Git history with the `security_scan` rules, one commit at a time: for each commit (oldest
first) only the lines that commit added (`git diff-tree -p --unified=0 --root`) are scanned, in the
file content of that commit. Without `from` it scans every commit reachable from `to` (default
`HEAD`): the **history scan**. With `from` it scans only the commits after `from` up to `to`: the
**incremental** result for new commits. At most `max_commits` (1–500, default 200) commits; merge
commits are skipped (their changes are scanned in their parents). Each lead names the commit that
introduced it, file, line, rule, severity, message, redacted snippet and fingerprint. Leads are
`scanner` evidence only; the result says so. Read-only Git through the same hardened, sandboxed path
as `security_scan`'s `changes` scope; no approval; allowed in plan mode.

### `security_finding({ action, … })` — writes the ledger (asks like Edit)

- `record`: `threat_id`, `file`, `line`, `title`, `message`, `origin` (`model`, `scanner` or
  `history`; default `model`; `user` is refused), optional `revision` (default `HEAD`), `rule`, `fingerprint`,
  `introduced_in`. The revision is resolved to a commit id, the file must exist there and have that
  line, the threat must exist, and reachability from the threat's entry point to the line is traced
  and stored. The new finding is a `candidate`.
- `propose_patch`: `finding_id`, `patch` (a unified diff with `a/` and `b/` paths, at most 256 KiB,
  every path relative and inside the repository). It is stored, never applied to the workspace.
- `export_sarif`: `sarif` (output workspace path, `.sarif` or `.json`). Writes SARIF 2.1.0 (see
  below). `finding_ids` limits the export.
- `import_sarif`: `sarif` (input workspace path). Adds each result as an `import` candidate;
  results already in the ledger (same `id`) are skipped and counted.

The tool writes the ledger (and for `export_sarif` the SARIF file) through the file-system port,
asking like Edit (project rules for `security_finding` match by tool name). Not allowed in plan
mode. The approval reviewer treats `ledger` and `sarif` as file write paths: a path under `.orvlet`
is a configuration path and a call without an explicit path writes the default ledger under
`.orvlet`, so in both cases the reviewer leaves the approval to the user. Symbolic links that lead outside the workspace are
refused, as for the security baseline.

### `security_validate({ finding_id, mode, revision?, threat_model?, ledger? })` — runs commands (asks like Bash)

1. Creates a private scratch folder in the system temporary folder.
2. Exports the revision (`reproduce`: the finding's revision unless `revision` is given; `patch`:
   the finding's revision unless given; `repair`: `revision` is required and must differ from the
   finding's) with hardened `git archive` into the scratch folder and unpacks it with `tar`. The copy
   has no `.git` folder and no link back to the workspace.
3. For `patch`, applies the proposed patch to the copy (`patch -p1 --forward --batch`); a patch that
   does not apply fails the run without running anything else. The exit code of `patch` is not
   trusted (the macOS `patch` exits 0 after "Can't create", for example when the sandbox refuses a
   write): before applying, every file with a hunk is hashed and a file reached through a symbolic
   link refuses the patch; afterwards every such file must exist with new content (or be gone for a
   deletion), with no `.rej` file and no failure in the output (`Can't create`, `Permission denied`,
   `Operation not permitted`, `FAILED`, `hunk … failed`, `saving rejects`). Otherwise the run records
   `patchApplied: false` with the reason and the finding stays `patch_proposed`. For `repair`, checks with
   `patch -R --dry-run` whether the reviewed patch is present (exit 0 and no failure in the output).
4. Runs the threat's `reproduction.command` in the copy (in the workspace's folder of the copy when
   the workspace is a subfolder of the repository), then, in modes `patch` and `repair`, its
   `regression.command` when defined.
   Every command of a run goes through the execution port under the command sandbox in
   workspace-write mode **for the scratch folder only**, network **off**, the workspace and its Git
   folder protected (`protectedRoots`) and a private temporary folder in place of the shared ones.
   If this system cannot enforce the command sandbox, the run is refused.
5. Deletes the scratch folder whatever happened and records the run in the ledger, then applies the
   state transition above. Output kept in the ledger is the last 2,000 characters with secret values
   redacted and a SHA-256 of the full output.

Permission: `execute`, high risk, asks like Bash (project Bash rules do not match it; its own rules
match by tool name), never in plan mode. The approval shows the finding id, the mode and the revision; the commands that run are
the ones in the threat model file the user can read and review. The approval reviewer may approve it
like any ordinary request.

### `security_review({ finding_id, decision, note? })` — the user's decision

`decision` is `confirm`, `dismiss`, `approve_patch` or `reject_patch`; `note` (at most 1,000
characters) is required for `dismiss`. The tool **always asks the user**, in every permission mode
including Full access and Plan (a review records a decision and changes no code) and with an approval rule in place (`alwaysAsk`), offers no "always allow"
(`askOptions.allowAlways: false`), and the approval reviewer never answers it (a prompt without
"always allow" is a reviewer hard limit, `specs/approval-reviewer.md`). The prompt shows the finding id,
the decision and the note (the evidence is in the ledger file the user can open). Allow records the review with `by: "user"`; Deny records
nothing. In a run that cannot ask (headless without a client), it is refused.

## SARIF 2.1.0

`export_sarif` writes `{ "$schema": "https://json.schemastore.org/sarif-2.1.0.json", "version":
"2.1.0", "runs": [...] }` with one run per bound revision:

- `tool.driver`: name `Orvlet security validation`, `rules` = the threats used (`id`, `name`,
  `shortDescription`, `properties.category`).
- `versionControlProvenance`: `[{ repositoryUri, revisionId }]`. `repositoryUri` is
  `urn:orvlet:workspace:<first 16 hex of SHA-256 of the workspace identity>`: no local path, remote
  URL or user name leaves in the file.
- `originalUriBaseIds.SRCROOT` describes the repository root without a URI; every location is
  `{ artifactLocation: { uri: <file>, uriBaseId: "SRCROOT" }, region: { startLine } }`.
- Each finding is a result: `ruleId` = threat id, `message.text`, `level` (`error` for `reproduced`
  and the patch states, `warning` for `candidate`, `note` otherwise), `kind` (`fail` for reproduced
  and patch states, `review` for `candidate` and `not_reproduced`, `pass` for `repair_verified`,
  `notApplicable` for `dismissed`), `partialFingerprints` (`orvletFinding/v1` = id, and
  `orvletScan/v1` = scanner fingerprint when present), `suppressions` (`external`, `accepted`, the
  user's note) for dismissed findings, and `properties.orvlet` with state, origin, revision, blob,
  introducedIn, rule, reachability, patch hash, validations (without output tails), reviews and,
  for an entry the tools did not trust, `unverified` (the reason; see "Ledger integrity").

`import_sarif` accepts SARIF 2.1.0 from Orvlet or other tools (at most 8 MiB and 1,000 results):
`ruleId`, the first physical location and `message.text` are required; the revision comes from
`properties.orvlet.revision` or the run's `versionControlProvenance[0].revisionId` and must be a
full commit id. An imported claim (`properties.orvlet.state`, `kind`, suppressions) is stored as
`importedState` and is never evidence: every imported finding starts as a `candidate`, and its
threat id must exist in the threat model or it is reported and skipped. Exporting and importing the
same ledger keeps id, threat, location, revision, blob, origin chain (as `importedState` and the
original origin in `properties`), rule, fingerprint and message.

## Limits

- Reproduction proves what the threat model's oracle checks, in a copy, without network, at one
  revision. It is not a penetration test of a deployed system and says nothing about other threats.
- The reachability graph is name-based; see "Reachability".
- Exports never contain output tails, local paths or secrets; patches are included in the ledger but
  not in SARIF (only their hash).
- No finding is disclosed, uploaded, pushed or applied automatically. Applying a reviewed patch is a
  normal edit or commit the user approves.

## Verification

- `apps/orvlet-cli/packages/core/test/security-validation.test.ts`: threat model validation, the
  call graph, ledger state transitions, the ledger seal and evidence check (a hand-written
  `repair_verified` with a forged user review is read and exported as an unverified candidate), the
  patch application check (the macOS `patch` exit 0 after "Can't create", symbolic-link targets),
  the refused `origin: "user"`, SARIF export/import round-trip, history line parsing and the
  tool permissions (read tools without approval, `security_finding` asks like Edit,
  `security_validate` asks like Bash, both refused in plan mode, `security_review` asks in Full
  access and plan mode and offers no always-allow).
- `sdk/python/tests/test_real_cli_security_validation_row1497.py`: the built CLI (`orvlet acp`) in
  an isolated home with a scripted local model drives all five tools against a synthetic Git
  repository with vulnerable and safe routes, an older defect and a later commit-level variant:
  history and incremental scans, reproduction in the isolated copy, safe negatives, false-positive
  dismissal, patch retest, the user's approval and a deny, repair verification at the user's fix
  commit, SARIF export and import, and the workspace left unchanged by every run. It also forges the
  ledger in place and removes its findings with file writes (both reported, Orvlet's record used),
  and checks that a copy under another ledger path is not trusted.
- `apps/orvlet-cli/packages/core/test/security-validation-integrity.test.ts`: the seal binding
  (another identity or ledger path does not match), the head record (private-state path, mode 0600,
  HMAC, binding) and the read rules for rollback, deletion, unknown sealed entries and missing
  revisions.
- `apps/orvlet-cli/packages/core/test/security-validation-ledger-head.test.ts` (through the tool
  executor with real Git, file system and command sandbox): an earlier sealed ledger written back
  after the user's `reject_patch` exports `reproduced`, not `patch_reviewed`, and cannot verify a
  repair; a removed finding and a removed ledger file are reported and restored; a sealed finding
  copied from another repository is an unverified candidate, also when both sessions use the same
  workspace identity (its revision is not in this repository); with the working directory given as
  `/var/...` for a `/private/var/...` workspace, `record`, `security_validate` and `export_sarif` use
  their default paths.
- `apps/orvlet-cli/packages/adapters/test/sandbox/security-ledger-head-private-state.test.ts`
  (macOS): commands cannot read, copy, overwrite, remove, rename or create a head record in
  workspace-write, read-only, or Full access with the private-state guard.
