# Weight-Space Programming KL-Divergence Mixed-Precision Quantization Search (row 3273)

Status: feature contract. Extends the Weight-Space Programming workspace (`specs/weight-space-workspace-row3016.md`) and per-path recipe verification (`specs/orvlet-engine-recipe-requantization-row-1712.md`) with a bounded `QUANTIZE (WSP-KLD)` workflow inspired by Nace WSP-Quant.

## Goal

Find a verified per-tensor mixed-precision and outlier-rebalancing quantization recipe for a local checkpoint within a strict average bits-per-weight (bpw) budget and a hard search step cap, minimizing exact forward KL-divergence (`KL(P_ref || P_cand)`) over a deterministic local text+code calibration set. No gradient optimization, training loop, or network access runs.

## Ownership and boundaries

- **Pure domain math and search engine (no I/O, no `await`):** `packages/shared/src/wsp-kld-quantization.ts` and `packages/shared/src/wsp-kld-types.ts` (`@orvlet/shared/wsp-kld-quantization`, re-exported via `@orvlet/shared/weight-space`). Owns:
  - Numerically stable exact KL-divergence (`KL(P_ref || P_cand)`) over logit distributions.
  - Per-tensor effective bits-per-weight accounting matching MLX affine packing (`bits + 32 / groupSize`, or source width when kept).
  - Structural metadata and shape integrity verification (`verifyWspKldRecipeIntegrity`).
  - Per-tensor sensitivity ranking and budget-preserving mutation proposals (bit-width reallocation and outlier rebalancing scales).
  - Strictly monotonic, accept-only-improvements search loop with hard step cap (`runWspKldQuantizationSearch`).
  - Deterministic canonical receipt schema and SHA-256 integrity hash construction.
- **Session service owner:** `packages/services/src/weight-space/wspKldQuantizeService.ts` with offline safetensors evaluator `packages/services/src/weight-space/wspKldOfflineEvaluator.ts` (`@orvlet/services/weight-space/wspKldQuantizeService`). Owns:
  - Loading local `.safetensors` checkpoints via `@orvlet/shared/weight-space` without modifying the source file.
  - Evaluating candidate recipes through a pluggable `WspKldEvaluatorPort` (defaulting to a deterministic offline safetensors affine-quantization + calibration-projection evaluator over the file's real weights).
  - Enforcing fail-closed metadata/shape verification before returning or persisting any receipt.
  - Signing and writing receipts under `<workspacePath>/.orvlet/weight-space/receipts/<stamp>-quantize-kld.json` using the project-scoped Ed25519 key (`.orvlet/weight-space/receipt-key.json`) and canonical SHA-256 hash.
  - Verifying persisted receipts offline (`verifyWspKldReceipt`).
- **Desktop Main IPC bridge:** `packages/desktop/src/main/weight-space/weightSpaceIpc.ts` extends the single `orvlet:weight-space` channel (`IPlatformService.weightSpace`) with `op: "quantizeKld"`. Existing `op: "verify"` verifies signed WSP-KLD receipts through the same canonical JSON + Ed25519 format.
- **Interface:** `packages/ui/src/settings/weight-space/WeightSpaceQuantize.tsx` mounted as the `Quantize (WSP-KLD)` tab in `WeightSpaceSection.tsx` (Settings -> Models -> Weight space).

Inspection and search read the header, tensor windows and SHA-256 through read-only file descriptors. The checkpoint limit is 16 GiB across the selected file or its indexed shards. Single-file receipts retain their raw file digest. Multi-shard receipts hash a canonical ordered list of shard names and content digests. Full-buffer edit operations retain their existing cap.

Desktop Main selects the bundled engine when local config and tokenizer files exist. It passes the exact allocation and calibration corpus to a bounded offline subprocess. The native evaluator computes reference and candidate next-token distributions with the same tokenizer and prompt. Engine failures abort the search. Only absence of engine or model assets selects the projection evaluator.

## Mathematical and budget invariants

1. **Exact numerically stable KL-divergence:** For each calibration position with reference logits $z_{\text{ref}}$ and candidate logits $z_{\text{cand}}$ of equal positive length:
   - Compute log-probabilities using max-shifted log-sum-exp so arbitrarily scaled logits never overflow or underflow to `NaN`/`Infinity`.
   - Compute $D_{\text{KL}}(P_{\text{ref}} \,\|\, P_{\text{cand}}) = \sum_i P_{\text{ref}}(i)(\log P_{\text{ref}}(i) - \log P_{\text{cand}}(i))$.
   - Clamp floating-point rounding jitter in $[-10^{-12}, 0)$ to `0`. Any non-finite logit, mismatched row/vocab shape, or empty distribution fails closed.
2. **Bits-per-weight accounting:**
   - Quantizable tensors are 2-D or higher floating-point tensors (`F32`, `F16`, `BF16`, `F64`) whose last dimension is divisible by a supported group size (`32`, `64`, or `128`).
   - Allowed quantized widths are `2`, `3`, `4`, `5`, `6`, or `8` bits with group size `32`, `64`, or `128`, or `keep: true` (source dtype width).
   - Quantized effective bpw is `bits + 32 / groupSize` (two 16-bit group parameters—scale and bias—per group).
   - Every accepted recipe must satisfy `averageBpw <= targetBpw + bpwTolerance` (`bpwTolerance = 0.02`).
3. **Metadata and shape integrity verification (aligned with row 1712):**
   - Every recipe tensor must exist in the checkpoint manifest with matching shape and floating-point dtype.
   - No tensor shape may change; non-quantizable tensors (1-D norms/biases, integer tensors) must remain unquantized (`keep: true`).
   - Every quantized tensor must satisfy `lastDim % groupSize === 0` and exact U32 packed-word consistency (`(lastDim / groupSize) * groupSize * bits === packedLastDim * 32` with integer `packedLastDim` or valid affine packing).
   - Rebalancing scale factors must be finite and within `[0.5, 2.0]`.
   - Any mismatch causes immediate candidate rejection; a final recipe failing integrity verification fails the entire run closed with zero persisted receipt.
4. **Bounded strictly monotonic search:**
   - Step 0 evaluates a uniform same-size baseline recipe at or below `targetBpw` and records `baseline.kld` and `baseline.avgBpw`.
   - Each iteration `1..stepCap` (`1 <= stepCap <= 64`) proposes a budget-feasible per-tensor precision reallocation (guided by layer-role and weight-distribution sensitivity) or per-tensor outlier rebalancing scale.
   - A candidate is accepted only if integrity verification passes, average bpw stays within budget, and `candidateKld < bestKld - 1e-9`. Non-improving, tied, or invalid candidates are strictly rejected and logged in `history`.
   - Candidate evaluations never exceed `stepCap`.

## Failure semantics

- Missing, relative, non-file, or malformed checkpoints fail closed with a plain-English error.
- Invalid parameters (`targetBpw` outside `[2.0, 8.5]`, `stepCap` outside `1..64`, unknown calibration set) are rejected by Zod schema validation before execution.
- If the evaluator returns non-finite logits, mismatched dimensions, or shape-corrupted tensor metadata, the step (or baseline) is rejected and no unverified receipt is written.
- Receipt tampering (any field or hash modification) fails `verifyWspKldReceipt` and `verifyReceipt`.
- Source weight files are read-only and never modified.

## UI surface

Settings -> Models -> Weight space exposes four modes over the loaded file: `Read`, `Fix`, `Improve`, and `Quantize (WSP-KLD)`. The `Quantize (WSP-KLD)` panel provides:
- Target bits-per-weight input (`2.0`–`8.5`), hard step cap input (`1`–`64`), calibration set selector (`Text + code`, `Code-heavy`, `General text`), and rebalancing toggle.
- Baseline vs. best mixed-precision KLD delta summary, achieved average bpw, steps executed/accepted, and metadata/shape integrity verification status.
- Per-tensor mixed-precision recipe table and step audit trace.
- Signed local SHA-256/Ed25519 receipt panel with one-click offline verification.

## Verification

- Unit tests (`packages/shared/test/wspKldQuantization.row3273.test.ts`): exact KLD stability and non-negativity, budget accounting, shape/metadata integrity checks and negative controls, strictly monotonic search beating a uniform same-size baseline on synthetic calibration logits, strict rejection of non-improving and shape-corrupting mutations, and canonical receipt hash integrity.
- Service tests (`packages/services/test/wspKldQuantizeService.row3273.test.ts`): end-to-end bounded search over real local `.safetensors` files beating uniform baseline KLD, fail-closed rejection on injected shape corruption / non-improving evaluator, signed receipt persistence, and tamper detection.
- UI tests (`packages/ui/test/weightSpaceQuantize.row3273.test.tsx`): rendering and executing `Quantize (WSP-KLD)` mode, displaying KLD delta vs. uniform baseline, integrity verification, and signed receipt verification with zero network calls.

## Evaluator provenance (parity pass 4B)

- `WspKldReceipt` carries `evaluator` provenance (`kind`: `"offline-calibration-projection" | "orvlet-engine-forward" | "custom-evaluator"`, `label`, `note`) covered by the canonical receipt SHA-256 hash and Ed25519 signature.
- When using the default `wspKldOfflineEvaluator`, the receipt and UI (`WeightSpaceSection`, `WeightSpaceQuantize`) label metrics honestly as offline calibration-projection surrogate KLD and never claim model-forward next-token KL-divergence.
