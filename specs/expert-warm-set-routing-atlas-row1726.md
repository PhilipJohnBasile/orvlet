# Expert warm-set admission from a routing atlas (parity row 1726)

Status: specified 2026-10-30 before implementation. Supplement to
`specs/moe-expert-streaming-study-row1547.md` and
`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md` ("Beyond the resident budget").
This slice is local Python tooling and a deterministic harness; it changes no Engine source and claims
no Engine throughput result.

## What the row is

For a mixture-of-experts pack that the Engine streams from SSD, the store currently chooses which
experts stay resident with one online replacement policy and no knowledge of the user's prompts. The
row asks for a routing atlas collected from the user's own prompts, an admission policy that uses the
atlas to keep the user's hot experts resident, and a keep/reject gate: the policy is kept only when
the measured tokens per second improve over the current streaming policy.

The Engine's current policy, verified in source, is the default `scan-resistant` replacement of
`NativeJANGHExpertStoreRow1269` (row 2249): hits are protected, misses enter probation at the cold
end, and an eviction takes a probation slot before a protected one. Its cache is one slot pool per
bank shape, its capacity is `streamableExpertBytes / NativeExpertStreaming.workingSetFraction`
(fraction 4), the capacity must hold one whole layer so a prefill call can be served, and read-ahead
prefetches the next streamed layer's predicted experts at depth 1 (row 1547).

## Boundaries and ownership

| State | Owner | Where |
| --- | --- | --- |
| Routing trace from a local run | The user's local disk (the tool's scratch) | JSONL file named by the caller |
| Routing atlas | The tool (pure JSON, derived from one local trace) | caller's file |
| Warm-set admission plan and its evidence | The tool (pure JSON) | caller's file |
| Resident experts in a running Engine | The Engine store | unchanged; no Engine state is written by this slice |

The atlas and plan are local files. Nothing in this slice opens a network client, uploads a prompt,
stores prompt text, or changes a model or pack. A trace stores token ids and routing indices, never
prompt strings; the caller decides where that file lives and may delete it.

## Trace, atlas and plan formats

A **routing trace** is JSONL with one metadata line and one line per routed call:

```text
{"type":"meta","format":"orvlet.routing-trace","version":1,
 "model":{"id":"...","modelType":"olmoe","layers":16,"experts":64,"topK":8,"expertBytes":3538944},
 "sets":{"atlas":24,"eval":24}}
{"type":"call","set":"atlas","facet":"prose","prompt":0,"layer":3,"tokens":1,"ids":[7,11,...]}
```

`tokens` is the number of tokens in that call (`1` is a decode step; more is a prefill step) and
`ids` is the distinct routed expert set in router order. Capture is greedy, so a trace is
reproducible for a given model, prompt file and token limit.

A **routing atlas** is `orvlet.routing-atlas` version 1: model metadata, the source trace's decode
token and call counts, and per layer the decode selection count of every expert over the whole atlas
and per facet. Only decode calls count: a prefill call scans most experts and would make every expert
look hot. Counts are integers, so the atlas is comparable and hashable.

A **warm-set plan** is `orvlet.expert-warm-set` version 1:

```text
{"format":"orvlet.expert-warm-set","version":1,"capacity":768,"maxLayerExperts":64,
 "warmFraction":0.75,"pins":[{"layer":0,"experts":[4,9,...]}],
 "pinned":528,"unpinnedSlots":240,
 "evidence":{"baseline":{...},"warm":{...},"control":{...}},
 "decision":"keep","reason":"..."}
```

- **Quota.** `maxPins = capacity - maxLayerExperts`, `quota = min(experts, floor(maxPins ×
  warmFraction / layers))`; each layer pins its `quota` highest-count experts, ties by expert index.
  `maxLayerExperts` is the largest number of experts one prefill call can route in the largest
  bank-shape group; leaving that many unpinned slots is required so the store can always serve a
  prefill sweep without evicting a pin.
- **Replacement.** Pins are protected and never evicted. Every other slot uses the current
  `scan-resistant` policy exactly: a hit moves to the hot end and becomes protected; a new expert
  enters probation at the cold end; an eviction takes probation before protected. The baseline is the
  same replay with no pins.
- **Gate.** The tool replays a **held-out** trace (different prompts from the atlas, same user)
  under both policies and accepts only when (a) the plan is feasible, (b) the warm policy has fewer
  decode misses per token, and (c) modeled decode tokens per second are strictly higher. An
  uninformative control atlas (all counts equal) is replayed through the same planner and gate: its
  plan must be rejected, or the gate is not selective enough to be evidence.
- **Throughput model.** `1000 / (fixedMs + missMs × decodeMissesPerToken)`, with the row-1547
  v2-engine calibration `fixedMs = 50.4`, `missMs = 0.655` by default. The plan records the model and
  its source. This is a model, not a measurement; the plan's `decision` is evidence about the policy,
  never a claim about Engine tokens per second.

## Commands

```text
python3 scripts/moe-routing-atlas-row1726.py capture --model <MLX MoE folder> --prompts <file> --out <trace.jsonl>
python3 scripts/moe-routing-atlas-row1726.py atlas --trace <trace.jsonl> --out <atlas.json>
python3 scripts/moe-routing-atlas-row1726.py admit --atlas <atlas.json> --trace <held-out.jsonl> \
    --capacity <expert slots> --max-layer-experts <largest layer> --warm-fraction 0.75 --out <plan.json>
python3 scripts/moe-routing-atlas-row1726.py run --model <MLX MoE folder> --prompts <file> \
    --work <empty folder> --capacity <expert slots> --max-layer-experts <n>
```

`capture` loads the model with `mlx-lm`, patches only the routed `SwitchGLU` call to record the
selected ids, generates greedily, and writes the trace. `atlas`, `admit` and `run` never import MLX or
load weights. `run` performs the whole pipeline: capture one atlas and held-out set from the prompt
file, build the atlas, admit against the held-out set, and write `trace.jsonl`, `atlas.json`,
`admission.json` and `run.json`.

## Acceptance and limits

Acceptance for the row as a whole:

1. A routing atlas built from real local prompts on a real local MoE. This slice does this on
   `mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` (the only local MoE), with disjoint atlas and
   held-out prompt sets.
2. A deterministic admission policy and simulation whose keep/reject decision follows the gate above.
   Unit tests cover the count, quota, replay and gate arithmetic.
3. **Measured** Engine tokens per second better than the current streaming policy on the streamed
   pack. This is the missing step: the streamed pack is not on disk.

Exact missing run: `~/.orvlet/models/OsaurusAI--Naive-N0.5-Flash-JANGH2` (the row-1547 pack: 72
files, 102,973,378,936 bytes, 12,032 experts, 47 routed layers) is absent from this Mac. When it is
restored, capture `ORVLET_ENGINE_EXPERT_TRACE` for the row-1547 prompt families, build the atlas from
a disjoint prompt set, apply the pin plan in `NativeJANGHExpertStoreRow1269`, and run
`tests/fixtures/engine-expert-streaming-study.row1547.mjs` at the owner-chosen 80 GiB wired limit,
five repeats per arm, alternating order. The gate is the median decode tokens per second of the warm
policy against the same pack and budget under the current policy; simulation alone cannot pass it.

Limits stated before the run:

- A trace from OLMoE is not a trace from the JANGH pack: 16 layers × 64 experts versus 47 layers ×
  12,032 experts, different router and tokenizer. It proves the mechanism and the tool, not the
  JANGH result.
- The tool models one bank-shape slot pool. A pack with several bank-shape groups needs a per-group
  capacity split before its plan can be applied; the OLMoE checkpoint has one group.
- The throughput constants are the row-1547 v2 calibration on a different pack and budget. The
  simulation's tok/s is comparative and must not be quoted as an Engine benchmark.
- The atlas is only as good as the prompt set it was collected from. A held-out workload that does
  not resemble the atlas should fail the gate, and the uniform control proves the gate can reject.
- Read-ahead and prefetch are not simulated; they change latency, not which experts are required.
  The real gate must include them by measuring the Engine.

## Engine wiring (2026-11-09)

`ORVLET_ENGINE_EXPERT_PINS=<absolute file>` (off by default) makes `NativeJANGHExpertStore` apply an atlas warm set. The file is
`orvlet.expert-pin-order` (`scripts/expert-pin-order-row1726.mjs` builds it from the engine's own `ORVLET_ENGINE_EXPERT_TRACE`, decode
calls only, hottest first). Per bank-shape group the store pins, per layer, the first `floor((slots - experts of one layer) *
warmFraction / layers in the group)` experts: that is the per-group capacity split, and one whole layer stays unpinned so a prefill
call is always served. Pinned slots are never chosen as victims by a routed call or by read-ahead; everything else keeps the
scan-resistant policy. Statistics report `pinnedExperts`. The gate is the measured study (`--arms B`, 80 GiB wired limit, base versus
warm alternating, five repeats each); the plan is kept only if median decode tokens per second improve.
Test: `NativeJANGHExpertStoreRow1269Tests.theAtlasPinPlanKeepsItsExpertsResidentThroughChurn`.
