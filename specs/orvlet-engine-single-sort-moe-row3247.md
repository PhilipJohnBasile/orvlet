# Opt-in resident MoE single-sort prefill candidate

Row 3247 is a narrow experiment linked to row 1722. Neither row's scope or
status changes. The reference remains the default. No speed claim is made.

## Owner and behavior

The existing native Engine routed expert owners retain all inference state.
`NativeMoEPrefillPacking` owns only immutable packing code and per-call results;
it holds no model, cache, session, counters or persisted configuration. It uses
public pinned MLX Swift APIs. The architecture policy currently covers desktop
TypeScript under `packages/desktop/src`, not native Swift; no cross-module edge
or state ownership changes. Main, Local Host, lease routing and CommandInbox
ordering are unaffected. No migration or user-data write occurs.

`ORVLET_ENGINE_SINGLE_SORT_MOE=0` explicitly selects reference mode (2 `argSort` calls) and
`ORVLET_ENGINE_SINGLE_SORT_MOE=1` explicitly selects the single-sort candidate (1 `argSort` +
`orvlet_moe_single_sort_pack_v1`). Production model and expert modules normalize to evaluation
mode (`training == false`) upon construction and pass `training: training` through routed calls
so inference is never blocked by a stale `training == true` default.
Supported paths are resident `NativeJANGHRoutedBlock.prefill` (prepared float32
rows), `NativeGlm5NextSwitchGLU.callRouted` (float16/bfloat16/float32 rows), and
`NativeGLM4MoELiteSwitchGLU` (`glm4_moe_lite`, float16/bfloat16/float32 rows).
Streaming/compact JANGH banks, other model owners, training and CPU streams
retain reference. This is not an autodiff primitive; grad/jvp/vmap callers must
retain training/reference mode, including qualification callers.

Named layouts: flattened contiguous-or-copyable `[tokens,width]` activations
and uint32 `[tokens,routes]` expert IDs, 2...32768 tokens, 1...16 routes,
32...16384 width divisible by 32, at least 64 and at most 524288 route pairs.
Products must fit signed 32-bit indexing, checked without overflowing host Int.
Zero/negative dimensions, below-threshold, larger/unsupported layouts and dtypes
return nil before sorting or dispatch. Existing callers keep their existing
reference behavior (including existing errors) on refusal. Reference pack must
use the same input expert permutation, with its existing duplicate tie order.

Compute `order = argSort(ids)` once, without modifying keys or introducing a
new tie policy. The Metal pack copies uint16/uint32 payload words, writes sorted
expert IDs and writes `inverse[order[row]] = row` once per row. Unique permutation
destinations require no atomics or initialized inverse buffer. Padded columns
are guarded. Expert values remain opaque; existing router/format validation
owns ID range admission. Packing never changes precision, gate/up/down kernels,
score placement, reduction order or following-token state. Per-call results
expose the actual sort invocation count for component qualification; no global
logging or mutable diagnostic owner is added. Kernel failures propagate through
MLX's existing failure mechanism; no hidden retry is attempted.

## Qualification before default enablement

CPU tests cover policy bounds/overflow, duplicate permutation and inverse,
actual packing-source execution with 16/32-bit signed zero/NaN payload patterns,
padded columns, and restoration. These do not qualify Metal compilation or GPU
execution. Native component tests must compare candidate/reference order, IDs,
raw payload words and inverse for all three dtypes, threshold 63/64/65 and tail
widths, noncontiguous input and duplicate routes; instrument exactly one sort.

Parent must run the native component suite, then the existing JANGH and GLM
expert tests with identical weights/precision in evaluation mode. Compare output,
gate/up/down/reduction and subsequent token logits, KV/recurrent state and
sampling state with reference. Include unsupported/training/streaming refusal.
No GPU, model, app or benchmark execution is authorized by this candidate task.

Controlled timing requires an approved lane and frozen hardware/OS/SDK/compiler,
source and dependency hashes, model/quantization/tokenizer/template/prompt hashes,
cache policy, seed and memory limit. First run reference/reference A/A controls;
then alternate AB/BA reference/candidate on exactly the named admitted layouts.
Use at least five successful pairs per cell, explicit synchronization around
native timing, identical warmups, separate first-touch/load and resident phases.
Retain every sample and failure, routing engagement/sort counts, packing scratch
bytes and peak/resident memory. Measure component time, client TTFT, prefill,
completion wall time and subsequent decode. A packing microbenchmark cannot
establish an end-to-end win. Use the sibling qualification plan generator for
an auditable non-executing order/receipt template. Its explicit-adapter collector
accepts only complete pins and named cells, synchronizes each measurement,
alternates A/A then AB/BA, and retains failures without retry. The parent supplies
reset, warmup and existing Engine execution through that adapter; the collector
never launches a runtime by itself. Every measured arm must reset the same
initial prompt/cache state, including A/A controls. Reject noise-sized gains,
correctness failures, memory-limit violations or end-to-end regressions. Adopt
only a measured winner after independent review; opt-in alone is not acceptance.

## Provenance

Algorithm reference: an experimental MIT single-sort packing prototype
at `32e45d197aa6676d87d09e97793d5b0cd1597ce1`, scoped scout report
`docs/parity-workstreams/receipts/local-source-scout-20261106/report.md`.
The adapted packing loop retains its MIT copyright/license in the native package
`SingleSortMoE-LICENSE.txt`. No Python runtime or upstream package is imported.
Historical host/compiler evidence establishes provenance only.

## Review corrections

CPU admission reads the default device type without realizing MLX's lazy GPU stream. Qualification collection preserves explicit adapter failures and synchronization reports, rejects malformed numeric or correctness measurements, and validates pin types. Collection never grants acceptance or establishes native execution merely from an adapter record.

The adapter normalizes scratch, resident and peak byte counts to the same Engine allocator scope for each trial. Scratch and resident maxima are each included in the trial's peak; every counter must fit the pinned memory ceiling. Counters from different scopes must be normalized before collection. Returned measurements are retained before post-run synchronization; a synchronization error appends its failure and marks the retained sample unsynchronized.
