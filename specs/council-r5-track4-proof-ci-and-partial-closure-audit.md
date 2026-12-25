---
id: council-r5-track4-proof-ci-and-partial-closure-audit
title: Offline receipt integrity and pure CPU closure audit
type: architecture-design
status: draft
---

# Offline receipt integrity and pure CPU closure audit

The read-only Node CLI owns file discovery, archived non-JSON manifest verification, and
reporting. Git enumerates tracked JSON under the receipt root. An explicit fixture directory
uses recursive filesystem discovery. Shared owns component admissibility, statistical
recomputation and capsule verification. Both corpus validation and the in-memory mutation
battery must pass. An empty corpus, unmanifested unreadable JSON, invalid component, stale
statistical claim or surviving mutant fails the command. Legacy JSON is counted separately
and fails admission in strict legacy mode. Neither legacy JSON nor adjudicated historical
non-JSON confers runtime qualification. JSON mode emits a single report.

Historical committed `.json` blobs under `docs/parity-workstreams/receipts/` that hold
verbatim non-JSON artifacts (such as upstream HTTP error bodies, zero-byte aborted runs,
mixed log captures, NDJSON/concatenated JSON streams, deliberate malformed-input fixtures,
JSONC config snapshots, curl `000` status captures, or historical conflict receipts) are
preserved verbatim in Git and adjudicated by exact path and raw-blob SHA-256 in
`scripts/proof-integrity-archived-non-json.json`. In committed-corpus mode (`--receipts-dir`
unset), a UTF-8 JSON parse failure is classified as `archivedInvalidFiles` only when its
exact path and SHA-256 match the manifest and `--strict-archived` is not set. Any
unmanifested invalid `.json`, 1-byte SHA-256 drift, stale entry whose file now parses as
valid JSON, orphaned manifest entry absent from `HEAD`, invalid `--receipts-dir` fixture,
schema/component/statistical validation error, or `--strict-archived` mismatch fails closed
with exit code `1`.

The audit compares each original ledger claim and acceptance gate to reproducible
evidence. The CLI has no authority to change ledger status. No migration is required.
