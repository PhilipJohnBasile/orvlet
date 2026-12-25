---
id: claim-capsules-and-verifier-receipts
type: feature
status: active
title: Strict 8-State Ed25519 Verifier Receipts and Pre-Registered Claim Capsules
references:
  - transcript-failure-audit
  - benchmark-claims
---

# Strict 8-State Ed25519 Verifier Receipts and Pre-Registered Claim Capsules

This specification defines two offline, deterministic, fail-closed verification primitives in
Orvlet:

1. **Strict 8-state Ed25519 verifier receipts** (`@orvlet/shared/verifier-receipt`) that distinguish
   real passing assertions from zero-test runs, missing toolchains, infrastructure errors, and
   untrusted or stale receipts.
2. **Pre-registered claim capsules** (`@orvlet/shared/claim-capsule`) and the offline light CLI
   subcommands `orvlet claim validate` and `orvlet claim render` that enforce pre-registration,
   positive controls, strike-in-place corrections, and candidate-revision governance bindings.

Design inspiration is credited to an earlier project by the same author (`RFC-V02` local sandbox
verifier and dirty-worktree governance contracts, MIT) and `scrutineer` v0 claim capsule format.
All schemas, cryptographic envelopes, evaluators, markdown renderers, and CLI handlers in Orvlet
are independent TypeScript implementations using only Node.js built-ins (`node:crypto`,
`node:fs/promises`) with zero network calls and zero model runtime dependencies.

## Ownership and boundaries

- **`packages/shared/src/verifier-receipt.ts`** and **`packages/shared/src/wisp-verifier-audit-receipt.ts`**
  (subpath export `@orvlet/shared/verifier-receipt`): own the strict 8-state verifier verdict enum,
  native `orvlet.verifier-receipt.v1` schema, canonical JSON serializers (including 1-to-1 Python
  `json.dumps(sort_keys=True, separators=(",", ":"))` canonicalization), domain-separated Ed25519
  signing and verification helpers, 1-to-1 Python `wisp_verifier_fp_audit_v1` Ed25519 receipt
  verification, and fail-closed `evaluateVerifierReceipt` policy evaluation. Not re-exported from
  the renderer root barrel `packages/shared/src/index.ts`.
- **`packages/shared/src/claim-capsule.ts`**, **`packages/shared/src/claim-capsule-types.ts`**,
  **`packages/shared/src/claim-capsule-model-gates.ts`**, and **`packages/shared/src/claim-capsule-render.ts`**
  (subpath export `@orvlet/shared/claim-capsule`): own the claim capsule lifecycle state machine,
  cumulative schema and iron-rule validation, optional `RFC-V02` §4 governance and 5 native
  model-making gates, normalized gate classification (`cleared | failed | inconclusive`), canonical
  receipt-data hashing, and GitHub-flavored Markdown rendering. Not re-exported from
  `packages/shared/src/index.ts`.
- **`apps/orvlet-cli/packages/cli/src/claim-capsule-command.ts`** (dispatched from
  `apps/orvlet-cli/packages/cli/src/claim-command.ts` under the existing `orvlet claim` light
  command): owns file I/O (64 MiB cap), optional Ed25519 SPKI PEM public-key loading, argument
  parsing, Python-callable JSON reporting, and deterministic `0 / 1 / 2` exit codes for
  `orvlet claim validate` and `orvlet claim render` while preserving existing `orvlet claim`
  benchmark-claim subcommands (`register`, `add-receipt`, `verify`, `correct`, `show`). When
  `orvlet claim validate` receives a standalone RFC-V02 `pre_registered_capsule` document
  (`{ pre_registered_capsule, receipts, corrections }`), it delegates directly to
  `validatePreRegisteredCapsule` (`@orvlet/shared/verifier-receipt-hardening`) using
  `--registered-sha256`, `--verified-headers-file`, and optional `--prior-capsule-file` /
  `--prior-sha256` pins.

## Strict 8-state Ed25519 verifier receipts

### Verdict union and payload

Every verifier receipt uses an explicit 8-state verdict union:

`PASS | COMPILE_FAIL | RUNTIME_ASSERT_FAIL | RUNTIME_CRASH | TIMEOUT | NO_TESTS | REWARD_HACK_REJECT | INFRA_ERROR`

Each `VerifierReceipt` carries:

- `version`: literal `1`.
- `command`: non-empty command string executed by the verifier.
- `toolchainVersions`: map of tool name to non-empty version string.
- `exitCode`: integer process exit code.
- `executedAssertions`: non-negative integer count of assertions actually executed.
- `verdict`: one of the 8 strict verdict states.
- `stdoutSha256`: 64-character lowercase hexadecimal SHA-256 of verifier stdout.
- `verifierRevisionSha256`: 64-character lowercase hexadecimal SHA-256 pinning the verifier harness.
- `sandboxProfileSha256`: optional 64-character lowercase hexadecimal SHA-256 pinning the sandbox
  profile.
- `runCount`: positive integer count of verification runs executed.
- `unanimous`: boolean indicating all runs agreed on the verdict.
- `recordedAt`: ISO-8601 UTC timestamp.
- `candidateRevision`: non-empty revision identifier (commit SHA, snapshot fingerprint, or
  candidate digest) for the artifact under test.

### Canonicalization and Ed25519 signing

- `canonicalizeVerifierReceipt(receipt)` serializes the receipt as compact canonical JSON with
  object keys sorted recursively and `undefined` properties omitted.
- `signVerifierReceipt(receipt, privateKeyPemOrDer)` validates the receipt, prepends the explicit
  UTF-8 domain separation prefix `"orvlet.verifier-receipt.v1\n"` to the canonical payload bytes,
  signs with `node:crypto` Ed25519 (`sign(null, ...)`), and returns
  `{ receipt, signature: { algorithm: "Ed25519", publicKey, signature, fingerprint } }`, where
  `publicKey` is the raw 32-byte Ed25519 public key in Base64, `signature` is the 64-byte signature
  in Base64, and `fingerprint` is the SHA-256 hex digest of the raw public key.
- `verifyVerifierReceiptSignature(signedReceipt, publicKeyBase64)` verifies envelope shape, strict
  Base64 decoding, key binding, optional fingerprint match, and the domain-prefixed Ed25519
  signature. Any malformed input, key mismatch, or tampered field fails closed (`false`).

### Fail-closed evaluation policy

`evaluateVerifierReceipt(receipt, policy)` returns `{ status, passed, verdict, signatureVerified,
publicKeyFingerprint?, reasons }`:

- Resolves `status: "PASS"` (`passed: true`) **only** when every requirement holds:
  1. Receipt passes schema validation with `verdict === "PASS"` and `exitCode === 0`.
  2. `executedAssertions > 0`, `unanimous === true`, and `runCount >= (policy.minRunCount ?? 1)`.
  3. `toolchainVersions` is non-empty, contains no missing/placeholder entries, and includes every
     tool listed in `policy.requiredToolchains` (when configured).
  4. `verifierRevisionSha256` equals `policy.expectedVerifierRevisionSha256` (when provided).
  5. `candidateRevision` equals `policy.expectedCandidateRevision` (when provided).
  6. `sandboxProfileSha256` equals `policy.expectedSandboxProfileSha256` (when provided).
  7. When `policy.requireSignature === true`, the receipt is signed and its Ed25519 signature
     verifies against at least one key in `policy.trustedPublicKeys`. If a signature is present
     even when not required, a broken signature still fails closed.
- Any missing toolchain, `NO_TESTS`, `INFRA_ERROR`, `executedAssertions === 0`, non-unanimous run,
  insufficient `runCount`, missing or invalid signature when required, untrusted signer key, or
  mismatched verifier/candidate/sandbox digest resolves to `status: "incomplete"` (`passed: false`)
  with machine-readable `reasons[]`.
- Trusted, revision-matched receipts whose verdict is `COMPILE_FAIL`, `RUNTIME_ASSERT_FAIL`,
  `RUNTIME_CRASH`, `TIMEOUT`, or `REWARD_HACK_REJECT` resolve to `status: "FAIL"` (`passed: false`)
  with the corresponding machine-readable verdict reason.

### 1-to-1 Python `wisp_verifier_fp_audit_v1` Ed25519 receipt interop

`@orvlet/shared/verifier-receipt` also verifies Python `wisp_verifier_fp_audit_v1` receipts emitted
by `audit_verifier_fp_v2.py` via `verifyWispVerifierAuditReceipt(receipt, policy)` and automatic
dispatch inside `evaluateVerifierReceipt` when `schema_version === "wisp_verifier_fp_audit_v1"`:

- **Byte-for-byte Python canonicalization (`canonicalizePythonJson` & `canonicalizeRawPythonJson`):**
  serializes JSON with recursively sorted object keys (Unicode code point order), compact `","` and
  `":"` separators, and `ensure_ascii=True` escaping (`0x00`–`0x1F` via standard JSON escapes or
  `\u00xx`, and `>= 0x7F` including `0x7F`, non-ASCII BMP characters, and UTF-16 surrogate pairs as
  lowercase `\uXXXX`), matching Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"))`.
  Because JavaScript `JSON.parse()` collapses Python float lexemes like `0.0` or `12.0` (such as
  `observed_fn_rate: 0.0` or `fn_rate: 0.0` on a 0-FN audit run) into integer `0`/`12`,
  `verifyWispVerifierAuditReceiptJson` and `policy.rawReceiptJson` (automatically extracted from
  raw capsule files by `orvlet claim validate` via `rawCapsuleJson`) parse raw JSON text while
  preserving exact numeric lexemes verbatim and rejecting duplicate object keys. Whenever
  `policy.rawReceiptJson` is provided to `verifyWispVerifierAuditReceipt`, the raw JSON text MUST
  parse strictly (zero duplicate keys) and equal the supplied `receipt` object value-for-value
  (including `signature`, modulo numeric formatting such as `0.0` vs `0`); any mismatch fails
  closed with `raw_receipt_mismatch` (`status: "incomplete"`, `passed: false`,
  `signatureVerified: false`) before trusting any signature or verdict.
- **Pre-registration timestamp extraction:** embedded verifier receipts enforce `registeredAt <`
  across `recordedAt`, `recorded_at`, `generated_at`, `created_at`, and Wisp's `created_at_utc`.
- **Signature envelope:** `{ alg: "ed25519", key_id, public_key_path?, canonical_payload_sha256,
  sig_b64 }`. The receipt minus `"signature"` is canonicalized with `canonicalizePythonJson`, hashed
  with SHA-256 and checked against `canonical_payload_sha256` (`payload_digest_mismatch` fails
  closed), then verified with `node:crypto` `verify(null, canonBytes, publicKeyObj, sigBytes)`
  against SPKI PEM or raw 32-byte Base64 keys in `policy.trustedPublicKeys`. When a SPKI PEM key is
  supplied, `key_id` must match `sha256(spkiPemBytes).slice(0, 16)`. Unsigned or untrusted receipts
  are never accepted unless `policy.requireSignature === false`.
- **Audit semantics:**
  - Rejects `mode !== "full"` (`non_full_audit_mode_rejected` -> `status: "incomplete"`).
  - Checks `verifier_revision_sha256` against `policy.expectedVerifierRevisionSha256` when provided.
  - Checks `promotion_eligible === true`, `negative_summary.pooled_fp === 0`,
    `negative_summary.infra_errors === 0`, `positive_perturbation_summary.infra_errors === 0`,
    `known_dirty_mutant_summary.passed === true`, and every entry in non-empty
    `behavioral_gate_self_tests` equal to `true`.
  - Resolves `status: "PASS"` only when every check succeeds; resolves `status: "incomplete"` on
    `mode !== "full"`, any `infra_errors > 0`, missing/invalid/untrusted signature or key, or
    revision mismatch; resolves `status: "FAIL"` on a trusted full receipt with `pooled_fp > 0`,
    mutant failure, self-test failure, or `promotion_eligible === false`.

## Pre-registered claim capsules

### Lifecycle states

```text
draft -> registered -> run -> verdict -> (corrected | superseded)
```

Validation obligations accumulate across states:

- **`draft`**: `capsule` (kebab-case id), `title`, and falsifiable `claim`.
- **`registered`**: `registered.decisionRule`, `registered.registeredAt` (ISO-8601 UTC),
  `registered.positiveControl`, non-empty `environment`, and `rerun.command`.
- **`run`**: at least one receipt (`receipt` or `receipts[]`) carrying `sha256` (64 hex),
  `recordedAt` (ISO-8601 UTC), and either inline `data` or a reference `url`.
- **`verdict`**: `verdict.outcome` (`cleared | not_cleared | refuted | inconclusive`) and
  `verdict.summary`.
- **`corrected`**: preserves all `verdict` fields plus non-empty `corrections[]` where each entry
  records `originalText`, `correctedText`, `reason`, and `date`.
- **`superseded`**: preserves all `verdict` fields plus a distinct kebab-case `supersededBy`
  capsule id.

### Iron rules and governance bindings

1. **Rule precedes data (`post_hoc_registration`):** `registered.registeredAt` MUST be strictly
   earlier (`<`) than every `receipt.recordedAt` (and any attached verifier-receipt or quant-parity
   timestamps). Equal or earlier receipts fail validation.
2. **Positive control before believing silence (`missing_positive_control`):**
   `registered.positiveControl` must be non-empty from `registered` onward; any `"cleared"` verdict
   requires observed positive control confirmation (`positiveControlObserved === true`) with no
   failing control flag.
3. **Corrections strike in place:** `"corrected"` requires non-empty `corrections[]` preserving the
   original struck text alongside replacement text, reason, and date, while keeping the original
   `verdict` present. Deleting or omitting the original verdict fails validation.
4. **Inline receipt hash verification (`receipt_sha256_mismatch`):** when inline `receipt.data` is
   present, its canonical SHA-256 digest (or raw UTF-8 SHA-256 for plain string data) must match
   `receipt.sha256`.
5. **Governance bindings (`governance`, optional):**
   - **Revision staleness (`candidate_revision_mismatch`):** comparing `expectedCandidateRevision`
     against `governance.candidateRevision` invalidates any mismatching capsule to
     `effectiveStatus: "stale"` (`stale: true`, `valid: false`).
   - **License lineage (`disallowed_license`, `missing_license_lineage`, `missing_license_provenance`):**
     every transitive input license must be in the policy SPDX allowlist (`["apache-2.0", "mit"]`
     by default) unless `readOnlyEvalOnly: true`.
   - **Strata digest (`invalid_strata_sha256`):** `strataSha256`, when present, must be a 64-char
     lowercase hex SHA-256 digest.
   - **Blind pass budget (`blind_pass_budget_exceeded`):** fails closed when
     `used > (limit ?? 1)`.
   - **Quant parity receipt (`invalid_quant_parity_receipt`):** validates finite `logitCosine`
     (`[-1, 1]`), finite `argmaxAgreement` (`[0, 1]`), and optional 64-hex
     `verifierRevisionSha256` / `auditSuiteSha256` digests.
6. **Five native model-making gates (`governance`, optional, fail-closed when present):**
   1. **Teacher-Ceiling-First Gate (`devSlicePassTarget` + `teacherBaseline`,
      `FM-TEACHER-CEILING-BLIND` / `brain/12 #49`):** declaring `devSlicePassTarget` requires an
      unprivileged `teacherBaseline` (`unprivileged === true`) pinned to the exact same 64-hex
      `datasetSliceSha256` with valid `teacherPassRate` in `[0, 1]`. `targetPassRate` must satisfy
      `targetPassRate <= teacherPassRate` unless `targetAboveTeacherExplicitlyRegistered === true`
      with a non-empty `rationale`. Violation codes: `missing_teacher_baseline`,
      `privileged_teacher_baseline`, `teacher_slice_sha256_mismatch`,
      `target_exceeds_teacher_ceiling`, `invalid_dev_slice_pass_target`, `invalid_teacher_baseline`.
   2. **Positive + Known-Dirty Mutant Controls (`mutantControls`, `FM-UNPROVEN-INSTRUMENT` /
      `brain/12 #43`):** requires `goldPassRate === 1`, `missingToolchainTreatedAsFail === true`,
      a non-empty `killedMutants[]` list where every entry has `killed === true`, valid `kind`
      (`trivial_stub | wrong_return | reward_hack_bypass | other`), and a real failure `verdict`
      (rejecting `PASS`, `NO_TESTS`, and `INFRA_ERROR` masquerading as killed). Violation codes:
      `mutant_gold_not_perfect`, `missing_toolchain_not_fail_closed`, `mutant_control_failed`.
   3. **SPDX License Lineage Fence (`licenseLineage`):** blocks non-allowlisted licenses (such as
      eval-only `qwen-research`) with `disallowed_license` unless `readOnlyEvalOnly === true`.
   4. **Zero-Contention Hardware Guard (`hardwareGuard`, `FM-CONTENDED-BENCHMARK` /
      `brain/12 #39, #48`):** fails closed with `hardware_contention_detected` if
      `contentionDetected === true` or `activeGpuProcesses` is non-empty; whenever `warmP50Ms` is
      reported, requires a finite `fixedWorkMsPerToken > 0` (`missing_fixed_work_ms_per_token`).
   5. **Immutable Stage Snapshots & Re-do Provenance (`stageSnapshot`):** validates non-empty
      `stageId`, 64-hex `manifestSha256` and `checkpointSha256`, optional 64-hex
      `parentStageSha256`, optional non-empty `backupRef`, and ISO-8601 UTC `createdAt`
      (`invalid_stage_snapshot`).
   6. **Anti-Goodhart Retrieval Gate (`retrievalGate`, Wave 5C / Council #10C `D-54C`,
      `FM-BENCHMARK-LOOKUP-MEMORIZATION` / `brain/12 #50`):** rejects literal repo/benchmark lookup
      tables or hardcoded repo-path boosts in rankers (`rankerAudit.hardcodedRepoPathBoosts === false`,
      empty `rankerAudit.literalBenchmarkLookupMatches`, plus optional static source scan via
      `scanRankerSourceForBenchmarkLookup` / `--ranker-file <path>`) and requires a blind unseen-repo
      holdout slice (`holdoutSliceSha256`, `unseenRepoCount >= 5`, `postCutoffCaseCount >= 50`,
      `trainingOverlapRepoCount === 0`, non-empty `baselineName`, `statisticallyPositiveLift === true`
      with `candidateMetric > baselineMetric`, and optional `p95LatencyMs <= maxP95LatencyMs`).
      Retrieval validation also requires an independently supplied frozen manifest digest
      (`--holdout-sha256`) and exactly one inline receipt with `data.retrievalCases`.
      Each row supplies a unique case ID, repository ID, candidate score and baseline score.
      Hash UTF-8 JSON of the ordered [repository ID, case ID] pairs. Match the digest
      against both pins, verify the declared counts and mean scores, and require the
      2.5th percentile of 2,000 fixed-seed paired case bootstrap replicates to exceed zero.
      Legacy aggregate-only claims remain readable and require per-case evidence to clear.
      Violation codes: `benchmark_lookup_memorization`, `insufficient_blind_holdout`,
      `holdout_repo_leakage`, `retrieval_lift_not_proven`, `retrieval_latency_budget_exceeded`,
      `invalid_retrieval_gate`.

### Markdown rendering

`renderClaimCapsuleMarkdown(capsule)` renders a self-contained GitHub-flavored Markdown comment
carrying the claim, frozen decision rule, positive control, environment summary, fenced rerun
command, hash-pinned receipt summary, optional governance and model-making gate bindings, verdict,
and strike-in-place corrections (`~~originalText~~`).

## Light CLI surface

`orvlet claim` remains a light command (dispatched before loading any agent runtime, model, or
network client). In addition to existing benchmark-claim subcommands, it supports:

- `orvlet claim validate <file> [--json] [--candidate-revision <rev>] [--public-key-file <pem>] [--ranker-file <path>]... [--require-signature]`
- `orvlet claim render <file> [--candidate-revision <rev>] [--public-key-file <pem>] [--ranker-file <path>]... [--require-signature]`

Limits and exit codes:

- Reads one local JSON file (at most 64 MiB) plus optional SPKI PEM public-key files, writes
  nothing, and makes no network requests.
- **`orvlet claim validate` Python-callable contract:**
  - Exit `0`: `status: "cleared"` (valid, not stale, all gates pass, cleared verdict).
  - Exit `2`: `status: "inconclusive"` (valid pre-verdict states `draft|registered|run`,
    `corrected`, `verdict.outcome === "inconclusive"`, or downgraded to inconclusive due to missing
    positive control or incomplete verifier receipt without hard failure or signature tampering).
  - Exit `1`: `status: "failed"` (invalid JSON/arguments/unreadable file/unreadable key file,
    `not_cleared`/`refuted`/`superseded`, `stale` candidate revision, post-hoc registration,
    receipt SHA-256 mismatch, license violation, teacher-ceiling-blind, mutant kill failure,
    hardware contention, missing `fixedWorkMsPerToken`, invalid stage snapshot, failing verifier
    receipt, or tampered/invalid/untrusted Ed25519 signature).
  - `--json` stdout always emits valid JSON (even on parse/read/argument errors) containing stable
    top-level `status` (`"cleared" | "failed" | "inconclusive"`), `capsule_sha256`, `checks`
    (boolean map per gate), and `violations` (`{ code, message, field? }[]`), while preserving
    `file`, `sha256`, `valid`, `state`, `effectiveStatus`, `stale`, `findings`, and `reasons`.
- **`orvlet claim render`:** Exit `0` when rendered cleanly to stdout; exit `2` when the capsule
  fails validation or is stale; exit `1` on invalid arguments, missing/unreadable/oversized file,
  or invalid JSON.

## Acceptance

Pure-CPU unit tests cover all 8 verifier receipt states, 1-to-1 Python `wisp_verifier_fp_audit_v1`
Ed25519 signing/verification (including cross-language Python ↔ Node verification with non-ASCII
payloads, `mode !== "full"` rejection, digest/signature tamper detection, and SPKI PEM `key_id`
binding), zero-assertion/missing-toolchain fail-closed handling, all three claim-capsule iron
rules, all five native model-making gates, `candidateRevision` flip invalidation to `stale`,
strike-in-place Markdown rendering, and light CLI `validate` (`0`/`1`/`2`) and `render` behavior.
