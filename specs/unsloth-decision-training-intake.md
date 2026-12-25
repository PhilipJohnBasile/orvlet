# Unsloth decision training source intake

Reviewed 2026-10-08. This is a research and acceptance contract for existing ledger rows 1431, 1432 and 1423, with related model-state and vision-training requirements 1556 and 1557. It does not change the current training protocol or grant an implementation acceptance.

## Source and origin

Pin Unsloth's `v0.1.904-beta` release to `a70b2a8f7b88c3b8492409efef1dce3d670787f6`. Its language-model conversion adds a newly initialized Clef joint schema head to the backbone's final hidden states. Unsloth's vendor manifest attributes the reference encoding and head to Cloudflare/Clef revision `6a3ac5fc030a3f33f7fa860a1271886b64a6606d`. The vendored source and license match the manifest's declared hashes; direct retrieval of that Cloudflare source revision returned HTTP 404, so independent upstream byte verification remains unresolved.

The useful behavioral reference is joint scoring of multiple typed questions and all their allowed options with one backbone prefill, trainable head plus optional LoRA weights, held-out calibration, and complete saved head/adapter/config artifacts. This is distinct from Orvlet's current candidate-letter scorer and its isolated candidate-logloss/Brier helper.

## Proposed acceptance boundaries

Existing System One owns the validated decision request and response contract. Main's training supervisor must remain the only job/process owner, and Local Host keeps task/workspace ownership. A future implementation must admit an explicit reviewed training objective and immutable licensed label dataset through the public schema, supervisor and worker together. A helper module or passing tensor test cannot establish this admission path. Preserve offline execution, explicit external-job selection, tool approvals, attempt/lease routing, local data and checksum-bound artifacts.

For row 1431, qualify choice, boolean/noul and ordered-score questions, multiple questions per state, candidate order/permutation, and the exact tokenizer/base/head/prompt revisions. Test meaningful label-learning against both a fresh-head baseline and the original model's existing decision scorer. A random untrained head is not an original chat model performance baseline. Report architecture and memory overhead, real Apple Silicon training, nonzero updates and reloaded scoring; qualify any external training backend separately. The observed release device selector uses CUDA, XPU or CPU, without an MPS branch. Its accelerated trainer therefore does not establish local Metal or MLX support.

For row 1432, keep train, calibration and final independent evaluation data distinct, bind calibration to model/task/artifact revisions, measure accuracy, log loss, Brier score, ECE and reliability, and expose caller-selected review thresholds. Test the transferred distribution and calibration after serialization and quantization. Confidence never grants tool authority. Source row-group holdouts and optional 13-word state-overlap filtering do not prove semantic deduplication, data rights or representative independent quality.

For row 1423, save/reload head weights, base/adapter revisions, tokenizer, processor, input limits and temperatures as one verified artifact. Compare on-disk reloaded outputs, not just the model still in memory. The inspected GGUF eligibility accepts Clef Qwen3.5 architectures and Laya ModernBERT; other architectures must report unsupported export accurately. Exact optimizer/RNG/scheduler/data-cursor continuation remains row 1556's separate qualification. Vision training and media inference remain row 1557 and their serving acceptance gates.

Input limits remain model-bound. The reference permits a larger serving length than training and truncates state while preserving the schema. This does not prove trained-context extension. A future Orvlet path must expose truncation and refuse unsafe overflow consistently with the existing context contract.

## Licensing and implementation boundary

The repository-level LICENSE is Apache-2.0, but the inspected Unsloth decision modules carry AGPL-3.0-only headers. The vendored Cloudflare reference carries Apache-2.0 attribution. Preserve file-specific copyright and license notices and verify the selected model and dataset terms independently. This intake copies no third-party implementation and starts no model download, training job, external API call or hosted service.

Full source findings, pinned-file hashes, screenshot claims and unrun cases are in the receipt (`docs/parity-workstreams/receipts/unsloth-decision-training-audit-2026-10-08/README.md`). Existing row criteria and acceptance statuses remain unchanged.

## Mac source candidates

The follow-up search found a concrete MLX Clef/Clef-Flash joint head loader, a Laya.cpp Core ML runtime, current llama.cpp decision graphs with a Metal path, and Nimble's existing MLX token scorer. The unofficial Unsloth-MLX API does not expose the new decision trainer in the inspected version. These are separately reviewed inference or general-training candidates; a complete MLX decision-head trainer remains unqualified.

Prioritize a smaller MLX Clef-Flash inference qualification, then a matching licensed MLX training objective, immutable artifact and protected evaluation. Preserve public package boundaries; the reference's reliance on MLX-VLM internals must be resolved before implementation. Adapt its maximum-probability confidence explicitly to the existing Orvlet entropy/calibration contract. Do not inherit its unauthenticated HTTP server or automatic remote image fetches. See the Mac candidate review (`docs/parity-workstreams/receipts/unsloth-decision-training-audit-2026-10-08/mac-candidates.md`) for pinned versions and unrun acceptance boundaries.

The 2026-10-08 follow-up (`docs/parity-workstreams/receipts/mac-decision-training-followup-2026-10-08/README.md`) identifies a separate source-backed local training route: LayaStudio trains Laya decision heads/adapters with MLX and reloads exported weights for evaluation. Laya MLX, Laya Core ML and Laya Apple supply additional inference and heterogeneous-serving references. This narrows the earlier inference-only search result; it does not establish a general MLX implementation of Unsloth's language-model-to-Clef trainer. Prefer a small Laya training/artifact qualification alongside the separate Clef-Flash inference qualification. Native inference remains Python-free; training source, saved Core ML packages, routing decisions and external benchmarks require their own runtime and accelerator checks. Exact full-state training continuation and a trained action/escalation head remain separate unqualified work.

## Experimental MLX trainer found in the upstream review queue

A later same-day search found [Unsloth Zoo PR 1615](https://github.com/unslothai/unsloth-zoo/pull/1615), pinned to `91fa550eff83349a83c77ba2a01916fcd652926f`. The live GitHub API reports open, not draft and not merged; the indexed page still labels it a draft. This is an upstream proposal, not a released feature or an Orvlet implementation. The user's direction includes experimental work, so retain and pursue this candidate without waiting for a release.

Selected implementation functions establish an MLX training candidate for Laya and Clef, including a seeded joint head added to a language model, decoder LoRA, four-bit Clef loading, decision-specific losses, calibrated saves, PEFT-style adapters and optimizer/progress checkpoints. This supersedes the earlier search's absence of a matching language-model-to-Clef training candidate. It does not supersede the required model, gradient, dataset, artifact and native app gates. Existing capability statuses remain unchanged.

Qualification must test the precise supported decoder and tensor layout, re-quantized saves and reloaded probabilities. Quantized decoders train through adapters; four-bit Laya training is refused. The reviewed Clef training path uses text prompts and freezes the output embedding and vision path as applicable, so multimedia loading does not establish visual fine-tuning. Resume restores optimizer state and progress but reseeds random draws; exact continuation with dropout remains unproven. Disable inherited external experiment reporting and preserve Orvlet's admitted training supervisor, native inference contract and local data. The reviewed files use AGPL version 3 or later notices; retain file-specific obligations before any reuse. No third-party implementation is copied by this intake.

See the pinned code review and acceptance crosswalk (`docs/parity-workstreams/receipts/unsloth-mlx-decision-pr1615-2026-10-08/README.md`). Source inspection and upstream test claims do not count as locally executed training or acceptance.
