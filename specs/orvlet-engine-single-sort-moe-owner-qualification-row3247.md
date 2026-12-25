# Single-sort MoE owner qualification fixture

This fixture supplements [the retained optimization contract](orvlet-engine-single-sort-moe-row3247.md) without changing its default or acceptance gates.

### Bounded owner qualification fixture

An additional explicitly enabled native test may construct tiny deterministic
full GLM and Naive/JANGH models through their existing contracts and routed
factory. The model remains the sole cache owner. Each process selects one
reference/candidate arm before the packing feature flag is initialized; both
arms use evaluation mode, identical deterministic weights, prompt tokens and
four greedy continuation steps. Retained pre-evaluation graphs must establish
candidate engagement on the real owner graph. Retain raw logits, all public
cache state tensors and metadata, memory counters and synchronized timings.
The pinned MLX DOT exporter labels Metal operations `CustomKernel`, without their
function names. A candidate arm therefore requires a retained reference receipt
for the same fixture version, owner and prompt length. Compare actual DOT labels:
one fewer `ArgSort` and one additional `CustomKernel` per routed layer, with the
layer count taken from the model contract. Preserve both raw graphs and reject
missing or mismatched reference inputs. These are graph topology observations,
not fabricated hardware dispatch counters. External orchestration still binds
the source/dependency pins and compares all outputs and model state.
Two fresh-cache warmups precede each measured arm. External orchestration owns
the A/A then AB/BA order, five pairs per cell, deadlines and RSS supervision.
Each process is limited to one owner and one prompt length (32 or 65 tokens),
512 MiB MLX allocation scheduling limit and 32 MiB allocator cache. The allocation
limit is not a hard process memory cap: a supervisor must terminate the process
above 1 GiB RSS or 120 seconds and retain the failure without retry.

The cached test compiler has a separate envelope: one build job at low priority,
at most 4 GiB process-tree RSS and 180 seconds. Compiler and runtime failures
remain retained separately. Neither lane resolves or downloads dependencies;
no app, other benchmark or model job runs concurrently with either lane.

This fixture is synthetic full-model owner/state evidence. Its forward/decode
timings are not client TTFT, checkpoint loading or production model performance.
It does not qualify tokenizer/template behavior, stochastic sampling RNG or
unobserved internal gate/up/down intermediates. Those original gates remain
required before acceptance or default enablement. No checkpoint is loaded and
no production state or interface changes.
