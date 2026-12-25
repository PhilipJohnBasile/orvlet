---
id: council-r3-wave-a3-codecs-spec-arbitrator-and-lora
title: Wave A3 codec, speculative verification and live overlay contracts
type: architecture-design
status: draft
---

# Wave A3 codec, speculative verification and live overlay contracts

## Ownership

Shared owns CPU reference transforms. The caller supplies checkpoint metadata, tokenizer boundaries,
verified distributions after temperature and top-k/top-p filtering, and independently collected
evaluation evidence. Each generation owns its own cursor, random stream and acceptance counters.
The local Host owns provider connections and tool approval. No persisted data migration is necessary.

## Checkpoint admission and text

For row 3368, distinguish ordinary text from reserved chatv2p3 delimiters, including inside tool
arguments. Parse thinking and named invoke parameters structurally. Map four reasoning levels to
explicit generation budgets. Admit only the pinned hybrid geometry, direct quantization descriptors
and optional matching DSpark layer taps. For row 3369, add packed bytes per unit, outlier columns,
metadata, sidecars, KV and working memory. Compare the result to 128 decimal GB. Report coding
and terminal fidelity uncertainty for heavy compression independently of available memory.

## Speculation

Rows 3372, 3382 and 3393 share one target verifier. Grammar precedes suffix copy, followed by
DFlash2, DSpark and MTP. A deterministic candidate has unit proposal mass. Accept with min(1,p/q),
sample the positive residual at first rejection, and sample a target bonus after full acceptance.
Greedy verification chooses the first target maximum. Attribute only examined proposals and advance
by emitted tokens. Back off low-acceptance sources for bounded rounds. Copy reads contiguous token
history across cache blocks. Refuse unknown dense-cache capabilities for quantized KV. Use five
MTP positions for DeepSeek V4.1. Local qwg discovery validates an explicit literal loopback origin
and compatible healthy descriptor. Discovery performs no networking. The Swift engine port
(`PhiloxShvqRow3372.swift`) mirrors the shared TypeScript reference exactly: Random123
Philox4x32-10 with little-endian word order, the `(word + 0.5) / 2^32` stream mapping, and
SHVQ admission accepting only `SHVQ15_G64`/`SHVQ3_G64` experts with `HQ8_G32`/`HQ4_G32`
trunk roles at group sizes 64 and 32. It is pure CPU arithmetic; no networking or I/O.

## Overlay qualification

Rows 3385 and 3397 bind each profile to adapter and base digests. Require compatible matrix
dimensions, rank, positive scale, matching target modules and direct unmerged overlay operation.
The evidence owner supplies sanitized rollout digests and observed verifier results. Bind each
reward to its rollout, repository split and checkpoint. Promotion requires Apache-2.0 provenance,
an independent unseen repository, passing holdout evidence, a claim capsule and bounded KL drift.
Invalid metadata or out-of-order transitions fail closed. All receipts describe CPU reference
behavior. Native serving, training, model fidelity and hardware residency require separate evidence.

Untrusted trajectory and adapter-manifest inputs are runtime-validated before admission. A
trajectory carries exactly a SHA-256 trajectory, repository and checkpoint digest, a `train` or
`holdout` split, `sanitized: true`, and `Apache-2.0` provenance; unknown fields, malformed
digests, or any other value fail closed. An adapter manifest carries exactly the base and adapter
SHA-256 digests, `Apache-2.0` provenance, `LORA` type, and unmerged, non-requantized flags; its
digests must bind to the admitted base and adapter, and admission re-runs the overlay checks.
Both parsers return frozen copies and perform no I/O.

The local reasoning budgets are 0, 1,024, 4,096 and 16,384 tokens. Enabled levels set the
chatv2p3 global reasoning_effort field. Off closes the thought prefix immediately. Raw-string
tool parameters preserve the distinction between text and tool framing. Escaping protects
reserved markers in user-controlled fields. Consumers interpret parameter types against tool schemas.

The planner accepts either normalized per-projection dimensions and packed byte counts or the
published JANGHT config/manifest pair with an independently supplied target shard inventory.
The latter compares target-only bits per weight at the declared three-decimal precision and charges
the DSpark sidecar separately. The reference uses disclosure thresholds of four bits for coding
and three for terminal work. Hardware headroom belongs in the caller's workspace reservation.

Published manifests (row 3369, checked 2026-12-11 against the files on Hugging Face). A JANGHT
repack keeps the direct release's geometry but replaces `quantization_config` with a `jangt`
block and a per-projection `quantization` map, so geometry admission accepts either descriptor
and reports which one it saw; the JANGHT bundle planner validates the repack's codes. An oMLX oQh
checkpoint declares `omlx_oqh` (`version` 1 and one `{bits, block}` entry per routed-expert
projection) beside the ordinary per-layer `quantization` map. The oQh planner requires version 1,
2 to 4 bits, a block of 64, 128 or 256, routed-expert projection paths that the affine map does
not also claim, and a caller-supplied shard inventory and parameter count; it reports the mean
expert bits, whole-checkpoint bits per weight and the same fidelity disclosures. Both planners
describe a checkpoint; neither decodes a weight.

Reward inputs carry sanitized artifact digests only. The caller resolves verifier receipts from a
trusted store. Each repository identifier must be stable across revisions. Holdout score and KL
limits are fixed before collection. Promotion returns a qualified overlay identity for its caller.
