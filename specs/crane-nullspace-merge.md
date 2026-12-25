# CRANE Nullspace Reasoning Injection Merge (`arXiv:2605.14084`, AX-6)

Status: feature contract. Extends Orvlet's local Weight-Space Programming services (`specs/wsp-kld-quantization.md`, `specs/weight-space-workspace-row3016.md`) with strictly offline, streaming layer-by-layer **CRANE** (**C**onstrained **R**easoning **A**daptation via **N**ullspace **E**diting) weight merging.

## Goal

Transfer reasoning capabilities from a local thinking checkpoint ($W_{\text{Thinking}}$) into a compatible base/instruct checkpoint ($W_{\text{Instruct}}$) while keeping strict tool-calling and structured-format activation directions invariant. All math runs locally and deterministically with streaming tensor I/O, zero network egress, symlink refusal, atomic checkpoint emission, and a SHA-256 + Ed25519 signed WSP diff receipt.

## Ownership and boundaries

- **Service owner (`packages/services/src/weight-space/craneNullspaceMerge.ts`)**:
  - Validates local paths (`instructPath`, `thinkingPath`, `outputPath`, optional `calibrationPath`, optional `workspacePath`), refuses symlinks (`lstat`) and non-`.safetensors` inputs, and inspects/hashes source checkpoints via `visitSafetensors` (`packages/services/src/weight-space/safetensorsCheckpoint.ts`).
  - Launches the isolated Python streaming worker (`packages/services/src/weight-space/orvlet_crane_merge.py`) via `python3 -I` with stripped proxies and `NODE_OPTIONS`, bounded timeout, and POSIX process-group cleanup.
  - Builds canonical WSP diff receipts (`kind: "crane-nullspace-merge"`), hashes them with `canonicalJson` (`@orvlet/shared/weight-space`), signs them using the workspace Ed25519 key (`.orvlet/weight-space/receipt-key.json`), writes receipts under `<workspacePath>/.orvlet/weight-space/receipts/<stamp>-crane-merge.json`, and provides offline verification (`verifyCraneNullspaceReceipt`).
- **Python streaming worker (`packages/services/src/weight-space/orvlet_crane_merge.py`)**:
  - Runs under `python3 -I` with `sys.addaudithook` (`socket.connect`, `socket.getaddrinfo`, `urllib.request`, `http.client`) and `ipaddress`-validated loopback-only socket enforcement.
  - Opens input files with `O_NOFOLLOW` / symlink refusal, validates header consistency across `instructPath` and `thinkingPath`, precomputes exact output offsets, and streams one tensor at a time into a temporary sibling file before atomic `os.replace`.

## Mathematical invariants

For each matching tensor pair $(W_{\text{Instruct}}, W_{\text{Thinking}})$:

1. **Verbatim preservation of 1-D norms, embeddings, and untouched tensors**:
   - Any 1-D or non-2-D tensor (norms, biases, scalars), non-float tensor, or embedding/LM-head tensor (when `preserveEmbeddings` is enabled, default `true`) is copied byte-for-byte from `instructPath` without modification.
2. **Task vector extraction & magnitude denoising**:
   - Compute $\Delta W = W_{\text{Thinking}} - W_{\text{Instruct}}$ in `float64` for matching 2-D float tensors (`F32`, `F16`, `BF16`, `F64`).
   - Apply magnitude percentile thresholding (`magnitudePercentile` in `[0, 100)`): entries below the empirical percentile of $|\Delta W|$ are zeroed to denoise small weight drift.
3. **Conservative Taylor Gate (`taylorThreshold`)**:
   - When per-tensor reasoning/format gradients (`reasoningGrad`, `formatGrad`) are supplied, evaluate conservative first-order Taylor gain $(-\text{reasoningGrad}_{ij} \Delta W_{ij}) - \lambda_{\text{safe}} |\text{formatGrad}_{ij} \Delta W_{ij}|$ and retain entries $\ge \text{taylorThreshold}$.
   - When external gradients are omitted, gate on normalized parameter delta saliency $|\Delta W_{ij}| / (\text{rms}(\Delta W) + \epsilon) \ge \text{taylorThreshold}$ (default `0.0` retains all denoised updates).
4. **Graduated Sigmoidal Nullspace Projection**:
   - Given either a format-subspace basis $V_{\text{format}}$ (with optional singular values/eigenvalues $\lambda_i$) or calibration activation snapshots $A_{\text{format}}$ (decomposed via deterministic SVD $A_{\text{format}} = U \Sigma V^\top$, taking top-$k$ orthonormal singular vectors), compute graduated sigmoidal damping coefficients:
     $$\alpha_i = \sigma_{\text{grad}}(\lambda_i) = \frac{1}{1 + \exp\!\left(-\kappa \ln\!\left(\frac{\hat{\lambda}_i + \varepsilon}{\tau}\right)\right)} \in (0, 1)$$
     where $\hat{\lambda}_i = \lambda_i / \max_j \lambda_j$ (defaulting to `1.0` when explicit basis vectors carry no spectrum).
   - Project $\Delta W_{\text{gated}}$ into the orthogonal complement without materializing $d \times d$ dense matrices:
     - Right-side linear input subspace (default for `[out, in]` linear weights): $\Delta W_{\text{proj}} = \Delta W_{\text{gated}} - (\Delta W_{\text{gated}} V_k)\,\operatorname{diag}(\alpha)\,V_k^\top$.
     - Left-side output subspace: $\Delta W_{\text{proj}} = \Delta W_{\text{gated}} - U_k\,\operatorname{diag}(\alpha)\,(U_k^\top \Delta W_{\text{gated}})$.
   - Dominant format-critical directions ($\hat{\lambda}_i \gg \tau$) receive $\alpha_i \to 1$, guaranteeing $\|(W_{\text{merged}} - W_{\text{Instruct}}) V_{\text{format}}\| \approx 0$ up to target dtype rounding while orthogonal reasoning directions transfer cleanly.
5. **Atomic emission & signed receipt**:
   - $W_{\text{merged}} = W_{\text{Instruct}} + \Delta W_{\text{proj}}$ is cast back to the source tensor dtype and streamed atomically.
   - The emitted receipt records source/output SHA-256 digests, merge hyperparameters, per-tensor diff metrics (`l2Delta`, `maxAbsDelta`, `residualFormatNorm`, `changedParameters`), peak RSS, canonical `receiptHash`, and Ed25519 signature.

## Failure semantics

- Missing, relative, non-`.safetensors`, or symlinked paths (`instructPath`, `thinkingPath`, `outputPath`, `calibrationPath`, `workspacePath`) fail closed before spawning or writing.
- Mismatched tensor names, shapes, or dtypes between `instructPath` and `thinkingPath`, or an already-existing `outputPath` (when `overwrite` is false), refuse cleanly without modifying any existing file or leaving partial temporary artifacts.
- Non-loopback socket connections or DNS resolution inside the Python worker trigger `PermissionError` (`network-refused`) via `sys.addaudithook`.
- Any modification to a persisted receipt invalidates `verifyCraneNullspaceReceipt` via SHA-256 or Ed25519 verification.

## Verification

- `python3 -m unittest -v tests/crane_nullspace_merge_test.py`: verifies streaming layer-by-layer safetensors merge, orthogonality $\|(W_{\text{merged}} - W_{\text{Instruct}}) V_{\text{format}}\| \approx 0$ with clean reasoning transfer, calibration-snapshot SVD format basis extraction, graduated sigmoidal damping, Conservative Taylor gating, unchanged 1-D norms/embeddings, symlink refusal, atomic non-overwrite guarantees, and `sys.addaudithook` network blocking under `python3 -I`.
- `pnpm exec tsx --test packages/services/test/craneNullspaceMerge.test.ts`: verifies end-to-end TypeScript service execution against the real Python worker, WSP Ed25519 receipt signing under `.orvlet/weight-space/receipts/`, offline verification via `verifyCraneNullspaceReceipt`, tamper detection, and symlink refusal.
