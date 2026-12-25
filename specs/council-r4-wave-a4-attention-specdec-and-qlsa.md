---
id: council-r4-wave-a4-attention-specdec-and-qlsa
title: Wave A4 attention and speculative decoding CPU references
type: architecture-design
status: draft
---

# Wave A4 attention and speculative decoding CPU references

Shared owns pure calculations and the in-memory ragged row state. Callers supply verified
artifact digests, byte budgets, model geometry, tokenizer or grammar state, and hardware
capabilities. There is no service wiring, artifact I/O, persistence, or migration.

## Scheduling and admission

- Row 3331 uses one admitted early and final pass per token. The target verifier uses the same
  transformed logits for target-only and speculative decoding. Apply the plausibility ratio
  against the final-pass maximum before contrasting and temperature scaling. A disabled
  request keeps final-pass logits and skips plausibility masking.
- Row 3333 checks oQ4e and BF16 shard identities against independently measured digests and
  requires Lightning MTP. Context stays within the declared limit and 256,000 tokens, with
  support for 200,000 tokens required. Exact n-gram hits select BF16 blocks. The bounded draft
  window and SSD budget determine which unique blocks to prefetch in first-use order.
- Row 3334 prices concurrent oQ4e Inkling-2-Mini slots from the 48-visit SWA, global, and
  convolution layout. The planner accounts for resident experts, the optional SSD paging
  pool, per-slot scratch, and OS headroom. SSD latency is a serial cold-read estimate.

## Sparse attention and rollback

- Row 3371 tracks logical and written KV ends per row. A single speculative epoch admits a
  bounded draft for each row and atomically settles all of its rows. Up to eight rejected
  positions remain masked and subsequent writes restart at the logical end. Float32 top-k
  uses three MSD threshold histograms and stable linear ordering of the selected indices.
  Positive and negative zero tie. Prefill descriptors bind kernel geometry and sidecar
  discovery prefers an admitted dflash2 directory over dspark. The Swift engine port
  (`RaggedKvBatch` and `radixFloat32TopK` in `RaggedKvRadixTopKRow3371.swift`) mirrors the
  shared TypeScript reference exactly: same draft bound (1...8), epoch-scoped atomic
  settlement, `writtenEnd` never regressing below the drafted end, `rollbackOffset` as
  `writtenEnd - logicalEnd`, non-finite scores rejected before the `k == 0` shortcut, and
  the same three-pass (shifts 0, 11, 22) threshold histogram with stable counting-sort
  passes. It is pure CPU state and arithmetic; no MLX buffer is touched.
- Row 3377 Ward merges minimize the increase in squared error to a ceiling of 512 clusters.
  The e-means reference uses deterministic farthest-first seeding, Euclidean assignment and centroid updates up to
  4096 clusters. Callers can reuse the immutable index across loops for the same latent keys. The Swift engine
  port (`QlsaFlashIndexerRow3377.swift`) mirrors the shared TypeScript reference exactly: same Ward merge cost
  and first-cheapest tie-break, same farthest-first seeding and incremental centroid updates, deep-copied
  immutable clusters, duplicate-token rejection, and the same `lsaMetalSafety` chip/geometry admission.
  It is pure CPU arithmetic; no Metal kernel is built or run.
  FlashIndexer routes to nearest centroids and reports logical token IDs and 256-token pages.
  Exact Ward construction is a reference for small fixtures. Million-token routing consumes
  a supplied or e-means-built index. Apple7 through Apple9 fall back to CPU. Apple10 and
  Apple11 require explicitly validated compiler, barrier, SIMD, and shared-memory geometry.

## Grammar and decode memory

- Row 3378 extracts the common literal continuation from canonical JSON schema branches at
  the current text prefix. Open scalar values stop the walk until the caller supplies the
  completed value. The string body boundary starts after its forced opening quote and
  includes the closing quote. Object field order is canonical and optional fields introduce branches.
  The caller must prove tokenizer boundaries before committing the span. DSpine verifies
  target positions for widths 2 through 16. VQ2 and VQ4 use low-bit-first indices and
  finite per-layer vectors with a caller-supplied reconstruction tolerance. The arena lays
  out aligned fixed regions once and exposes stable byte views for reuse. A cache key binds
  the ordered compiler flags, chip, OS, Metal toolchain, and kernel digest.

Invalid input fails closed before committing state. Synthetic checks qualify CPU reference
behavior. Native kernel implementation, packaged execution, real weights, accuracy and
throughput qualification remain separate.
