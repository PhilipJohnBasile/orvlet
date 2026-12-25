# Versioned soul canons with evidence-required criteria (row 2962)

Source: an earlier project's `souls.py` (MIT, owner-authored); code is Orvlet's (NOTICE.md). `@orvlet/shared/soul-canons` is pure over `GraphMemory`.

A **soul** says how work is judged in a domain or project and holds no project facts. A **canon** is modules of principles,
rejected failure patterns and weighted criteria (id, weight 0-1000, required, severity info/warning/error/critical,
`evidenceRequired`, `minimumVerifiedEvidence`, `evidenceKinds`, `allowNotApplicable`, and opt-in
`revisionBindingRequired` / `revisionBindingKinds`).

- **Versions are immutable.** `publishSoulVersion(soul, semver, canon)` stores the canon with its SHA-256. The same content
  again is a no-op; different content under a published version is refused (publish a new one). Slugs, semver, unique
  module and criterion ids, weights and the pass threshold (0-1, default 0.85) are validated.
- **Project and session mounting.** A project mounts a soul (`MOUNTS_SOUL`), pinned to a version or following the latest non-prerelease one. A `WorkSession` may mount a soul or supply inline `sessionOverrides`, which override any project mount for that same soul slug for that session only and add any extra session-only souls. `resolveSoulContext(graph, targetId, { sessionId?, sessionOverrides?, maxChars? })` builds a bounded text context and deterministic `contextDigest`.
- **Evaluation and opt-in candidate-revision binding** (`evaluateAgainstSoul`): per criterion the caller gives pass / warn / fail / unknown / not_applicable and
  evidence ids. Accepts optional `sessionId`, `sessionOverrides`, `candidateRevision` (string or `{ value, kind }` over `commit_sha`, `snapshot_fingerprint`, `document_version`, `artifact_digest`, `candidate_digest`), `gateId`, and `resumeFromEvaluationId`. A **pass on an evidence-required criterion counts only with enough verified evidence of an allowed kind**;
  otherwise it counts as `unknown` (`verified_evidence_missing`). When a criterion sets `revisionBindingRequired: true`, passing additionally requires qualifying verified evidence bound to the exact candidate revision (and an allowed `revisionBindingKinds` entry when declared); missing candidate revision resolves to `unknown` (`candidate_revision_missing`) and any candidate revision change after a prior pass or checkpoint invalidates the prior pass and resolves to `unknown` (`candidate_revision_mismatch`). `not_applicable` counts as `unknown` unless the criterion
  allows it. Unknown evidence ids are reported. Weighted score: pass 1, warn 0.5, fail/unknown 0.
- **Outcome.** A failing required or critical criterion is `failed`; a required `unknown` is `incomplete`; warnings or a
  score below the threshold are `warning`; otherwise `passed`. A soul mounted as not required does not fail the evaluation.
- **Version comparison and retention** (`compareSoulVersions`, `buildSoulRetentionReport`): `compareSoulVersions(graph, fromRef, toRef)` returns the structural, module/tenet (`principles`, `failurePatterns`), criterion, threshold, and SHA-256 digest diff between two soul versions. `buildSoulRetentionReport(graph, baselineIds, candidateIds, { minimumRetention? })` compares persisted evaluations across identical task corpora and identical resolved soul-context digests (`contextDigest`) for regression gating; mismatched digests or criterion sets fail closed (`comparable: false`, `passed: false`).
- **Persistence.** An evaluation is a `SoulEvaluation` node with `EVALUATED_BY_SOUL`, `USES_SOUL_VERSION` and
  `CITES_EVIDENCE` edges, plus `contextDigest`, `evidenceRefs`, and optional `candidateRevision`, `candidateRevisionKind`, and `gateId`. A model writes it, so it is unverified; a model can never produce verified evidence, so an
  evidence-required criterion cannot pass through the MCP tools.

Served by the `brain` MCP server as `brain_soul_publish`, `brain_soul_mount` (with optional `session` and `priority`), `brain_soul_evaluate` (with optional `session` and `session_overrides`), `brain_soul_compare_versions` (`compare_soul_versions`), and `brain_soul_retention_report` (`soul_retention_report`)
(`specs/orvlet-brain-mcp.md`). Tests: `tests/soul-canons.row2962.test.ts`, `tests/brain-mcp-server.row2971.test.ts`; real app
run: `tests/fixtures/brain-mcp-real-app.row2971.mjs`.
