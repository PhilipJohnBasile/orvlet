# MiniMax-M3.1-Flash: admission, DSpark and expert offload (row 2299)

Status: contract accepted 2026-10-30; model runtime not implemented. Part of the Orvlet Engine
(`specs/orvlet-engine.md`).

## Why

The row asks the engine to support MiniMax-M3.1-Flash (428B/23B MoE, sparse attention, 1M context,
DSpark draft head) with routed experts on SSD, and to record whether usable speed is reachable on a
128 GB Mac. `MiniMaxAI/MiniMax-M3.1-Flash` is 252.4 GB and absent; only the MiniMax M2 chat parser
exists in the engine.

Before a loader can be written, the configuration and the two resource decisions must be explicit.
This spec records them; it does not claim the model runs.

## 1. Configuration contract

`model_type` must be `minimax_m3_vl`. Fields are read from `text_config` when present:

- geometry: `num_hidden_layers` (1–1024), `hidden_size`, `num_attention_heads`, `head_dim`
  (default `hidden / heads`), `num_key_value_heads` (must divide the head count), `vocab_size`;
- MoE: `n_routed_experts` (2–1024, aliases `num_experts`/`num_local_experts`/`moe_num_experts`),
  `num_experts_per_tok` (1..experts), `moe_intermediate_size`, `n_shared_experts` (0–8),
  `moe_layer_ids` or `first_k_dense_replace` (otherwise every layer is MoE);
- context: `max_position_embeddings` ≤ 1,048,576, else `contextTooLarge`;
- DSpark (optional, all-or-nothing): `dspark_block_size` 2–16, `dspark_noise_token_id` inside the
  vocabulary, a non-empty `dspark_target_layer_ids` inside the layer range, `dspark_markov_rank`
  1–1024.

Every failure is a typed `ContractError` before any allocation: `notMiniMaxM3`,
`invalidGeometry`, `invalidExperts`, `invalidDSpark`, `contextTooLarge`.

## 2. Expert offload

`NativeMiniMaxExpertOffloadPlan.make(contract:expertBytes:budgetBytes:)` prices one routed expert
from the geometry and bit width (gate, up and down projections; affine scales and biases at four
bytes per 64 weights), refuses a budget below one expert, and reports how many whole experts stay in
the pager (`residentSlots`), the paged bytes and the read-ahead depth (`top_k`, capped at 4). The
store itself is `NativeRoutedExpertPager` (row 2293), which pages whole experts from safetensors
headers.

## 3. DSpark

`NativeMiniMaxDSparkPlan` holds the block size, target layers, Markov rank and noise token. A block
drafts `blockSize - 1` tokens; every drafted token costs exactly one verify row whether accepted or
rejected; an accepted prefix of `k` emits the target's own token plus `k` drafts; a block with zero
acceptance is not worth drafting. The sampled verifier itself is row 1693's
(`NativeDSparkSampledRow1693`), not duplicated here.

## 4. Acceptance and what is proven

The row's criterion is a real 252.4 GB checkpoint generating usable text with experts offloaded, and
a recorded speed answer on 128 GB. That needs the owner's weights and a model runtime.

Proven 2026-10-30 with an executed harness (no engine build; lane held):

- the contract decodes a 62-layer / 128-expert / top-8 / 1M-context / DSpark configuration;
- ten refusal paths (head mismatch, KV head mismatch, top-k, expert count, context, MoE layers,
  DSpark block, noise token, target layer, Markov rank) plus a non-M3 model type;
- expert byte pricing at 4 and 2 bits, the 10-of-128 offload split and the sub-expert refusal;
- DSpark block accounting: five drafts per block, one verify row each, emitted-token counts, the
  zero-acceptance rule, and the refusal when no DSpark head is declared.

Not proven: any MiniMax-M3.1-Flash forward, `minimax_m3_vl` registration with a model class, sparse
attention kernels, DSpark sampling with real weights, expert offload against a real checkpoint, and
any tok/s number.

## Verification (2026-10-30)

The merged tree builds and `NativeMiniMaxM3Row2299Tests` runs to **5/5 passing** under
`swift test --skip-build`. The "moe layers" refusal case exposed a real defect: a
`first_k_dense_replace` past `num_hidden_layers` formed an invalid Swift range and crashed the
process before the contract could refuse; the contract now refuses it with
`invalidExperts("moe_layer_ids")`. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`,
`pnpm check:english`, runtime identity — pass. Still absent: the model class, sparse attention,
DSpark with real weights and the 128 GB speed answer.

## Native registry admission

The M3 configuration contract owns text, sparse-indexer and vision geometry validation. A missing
`vision_config` describes a text-only export. If the block is present, validate the tower and
projector dimensions. The published mixed-format pack needs its sparse block indexer, 3D rotary
vision tower, patch merging, and weight conversion before registry admission. Keep
`minimax_m3_vl` unregistered until an executable adapter exists. Parsed geometry and DSpark or
routed-expert plans are evidence for inspection only. Checkpoint files are read-only.
