# Model Provenance Manifest & Integrity Verifier Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## 1. Overview
The Model Provenance Manifest system guarantees deterministic behavior across local open-weight model checkpoints. It records and verifies cryptographic SHA256 checksums, exact quantization recipes (e.g. Q4_K_M, oQ2, FP8), tokenizer revisions, and chat template formats to prevent formatting drift and corrupt conversions.

## 2. Requirements
1. **Manifest Metadata Schema**:
   - Record `modelId`, `modelPath`, `quantization`, `tokenizerRevision`, `chatTemplateFormat`, `fileSize`, `checksumSha256`.
2. **Integrity Verification**:
   - Compare observed file SHA256 against recorded manifest hash.
   - Flag `integrityStatus` as `verified`, `mismatch`, or `unverified`.
   - Record specific issue warnings (e.g. tokenizer hash changed, quantization metadata missing).
3. **Serialization & Inspection**:
   - Read/write `manifest.json` sidecar files adjacent to model folders.
   - UI dialog for inspecting model provenance and running hash checks.
