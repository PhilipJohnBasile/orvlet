# Orvlet Engine: trending architectures (2026-10-24)

Scope: load support for Hugging Face trending model types that the engine did not register, from
`docs/parity-workstreams/receipts/engine-perf-20261024/trending-top100-20261024.json` (rows with
`engineArchitectureRegistered=false`). The Muse family (`muse_*`) belongs to another workstream and is
untouched. GGUF-only architectures come from the pinned llama.cpp; supporting them needs a dependency bump
that the owner has not approved, so they are only recorded. No default, dependency, MLX patch or network
behaviour changes here.

## spark2_5 (XHToken/Spark-X2.6-4B, Apache-2.0)

Dense decoder, 4.11 B parameters, 36 layers, repeating three `sliding_attention` layers then one
`full_attention` layer. Reference: mlx-lm 0.32.2 `mlx_lm/models/spark2_5.py`. The Swift port
(`NativeSpark25Model.swift`) follows it:

- One fused `q_k_v_proj` split into query, key and value; head-dimension 256, grouped key/value heads.
- Rotary embedding per layer type from `rope_parameters[layer_type]` (`rope_theta`,
  `partial_rotary_factor`; the full-attention layers rotate the first quarter of each head), non-traditional.
- A head-wise sigmoid output gate: `g_proj(x)` (one value per head), sigmoid in float32, cast to the
  attention dtype, multiplied into each head before `out_proj`. `g_proj` stays unquantized (mlx-lm's
  `quant_predicate` excludes it; the loader quantizes only modules that ship `scales`).
- A GELU (exact) gated MLP, RMSNorm pre-norms, tied embeddings (`model.embedding`; `model.embed_tokens` is
  renamed on load, a tied `lm_head` is dropped, `rotary_emb.inv_freq` is dropped).
- Cache: sliding layers use the pinned sliding-window cache (`makeSlidingWindowKVCache`, window
  `sliding_window`), full layers the ordinary attention cache. Masks are built once per kind from the first
  layer of that kind, as in the reference.
- Configuration is validated at load and refused with `invalid_model` when: `model_type` differs, `hidden_act`
  is not `gelu`, `gate_attn_act_mode` is not `sigmoid`, the head-wise gate is disabled, `layer_types`
  contains anything but the two names or has the wrong length, `rope_parameters` lacks a used layer type, a
  rotary dimension is zero, odd or larger than the head dimension, or the query heads are not a multiple of
  the key/value heads. Missing `layer_types` fall back to the three-plus-one pattern, as in the reference.
- Registered as `spark2_5` through `LLMTypeRegistry.shared.registerModelType` in every place the engine
  registers its own types, and listed in `NativeModelFamilies.language`. LoRA covers the layers.

### Chat template and tool calls

The published `chat_template.jinja` renders through the engine's ordinary tokenizer path (system block with
`<tools>` JSON, history, assistant `<tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>`,
`<|Tool|><tool_response>` turns, `<think>` generation prefix). It contains `<arg_key>`, so the pinned
`ToolCallFormat.inferred(fromChatTemplate:)` selects the GLM4 parser, which accepts the function name
directly followed by the first `<arg_key>`. No parser was added.

### Template compatibility

The published template calls `tojson(separators=...)`, which transformers supports but the pinned Jinja does not
(it fails with "Unexpected keyword argument 'separators'"). `TemplateCompatibility.normalize` (in
`MLXTokenizer.swift`) rewrites such calls to a plain `tojson` before rendering, for any checkpoint whose
template needs it and whose own template is used. The `(', ', ': ')` form (assistant tool-call arguments) is
Python's default and renders identically. The compact `(',', ':')` form (tool definitions in the system block)
has no exact equivalent and renders with default spacing: a documented deviation that affects tool prompts
only; tool-call quality with it has not been measured. The pinned GLM4 parser keeps a bare number as text.

### Acceptance

1. Swift tests (`NativeSpark25Tests`): configuration decode and refusals, registry, a tiny random-weight
   forward (logits shape, rotating versus ordinary caches, cached decode equals the full pass past the
   sliding window), sanitize, template inference and tool-call parse, and the opt-in real-weight cases
   below.
2. Parity: greedy token IDs from the engine's literal-input qualification path
   (`specs/orvlet-engine-performance-qualification.md`) equal mlx-lm's greedy IDs for the same input IDs over
   at least 64 tokens, for one 4-bit conversion made with `mlx_lm convert -q` and loaded by both.
3. One performance cell against mlx-lm with `bench/perf-matrix.mjs`.

Receipts: `docs/parity-workstreams/receipts/engine-perf-20261024/arch/`. Where a step could not run (disk or
memory floors), the receipt says so and records what was substituted; a substitute is never described as
the real checkpoint.

## Assessment of the other unregistered types

Recorded on 2026-10-24 from the Hugging Face API and the installed mlx-lm 0.32.2 and transformers 5.20.2.
mlx-lm has no implementation of any of them. The Python environment has no torch, so the transformers
classes (present for `hy_v3` and `kolibri1`) cannot be executed as a numerical reference. No port is made
without an executable reference and a checkpoint that fits the disk floor.

| type | repository | licence | parameters | reference | decision |
| --- | --- | --- | --- | --- | --- |
| `raon1_mini` | KRAFTON/Raon-1-mini-preview | Apache-2.0 | 28.8 B (MXFP8) | custom code in repo (`modeling_raon1_mini.py`); MLA, recurrent delta attention layers, 4 mHC streams, SiTU activation | not implemented: several new operators, no executable reference |
| `hy_v3` | tencent/Hy-Memory-30B-A3B | Apache-2.0 | 30.1 B (A3B MoE, BF16, about 60 GB) | transformers `hy_v3` only (no torch here) | not implemented: no executable reference; checkpoint far over the disk floor |
| `flint` | RecursiveSI/flint | Apache-2.0 | 39.8 B (BF16, about 80 GB) | rec (`rec_mlx`) and Rapid-MLX, published 2026-10-21 and later | implemented 2026-10-26 from rec's reference: `specs/orvlet-engine-flint-architecture-row-2036.md`, chat protocol in `specs/orvlet-engine-flint-chat-protocol-row-2038.md` |
| `granite_switch` | ibm-granite/granite-switch-4.1-8b | Apache-2.0 | 8.8 B | none in mlx-lm or the installed transformers; LoRA adapter switching, Mamba hybrid, control-token gain | not implemented: no reference; adapter semantics need design |
| `kolibri1` | Aleph-Alpha/Kolibri-1 | Apache-2.0 | 78.1 B (FP8) | transformers `kolibri1` only (no torch here) | not implemented: no executable reference; far beyond the machine's memory at 4-bit |

`gemma4_assistant` and `gemma4_unified_assistant` rows (google/gemma-4-*-it-assistant) are Gemma 4
multi-token-prediction drafter heads, not standalone chat models. The engine already loads them as drafters
through the pinned `MTPDrafterModelFactory` (`NativeGemma4AssistantMTPRow1274.swift`,
`specs/orvlet-engine-gemma4-mtp-v153-row-1274.md`); the snapshot flag reflects only that they are not
`LLMTypeRegistry` chat types. Nothing is ported.

## Refresh (row 1721, 2026-11-10)

The snapshot script accepts `ORVLET_ENGINE_BINARY` so the engine's own
`bench --list-model-types` answer comes from the checkout's current build
rather than a stale release binary in a cloned `.build` cache; without it
the release path and then the source scan apply, as before. The refreshed
snapshot and diff live in
`docs/parity-workstreams/receipts/row1721-20261110-w2d-req/`; its
`dispositions.md` lists every fitting family the engine does not admit,
with the reason category (GGUF-only in the pinned llama.cpp, no
executable MLX reference at the pinned versions, non-chat modality, or
checkpoint over the local floors). A fitting family is either admitted by
the engine binary's own type list or appears in that list — never both
silently. Porting a listed architecture still requires an executable
reference and a fitting checkpoint, per the assessment above.


## WATCH-1721-CONTRACT audit (2026-11-17)

The original row1721 criterion remains: “A re-runnable script snapshots the Hugging Face trending
top 100 model families daily, diffs against the previous snapshot, and every trending family that
fits this Mac loads and chats correctly in the Orvlet Engine or is listed with the reason it cannot.”

The snapshot CLI owns snapshot state; coverage is a derived report, not a second support registry.
The existing sampling boundary is the top 100 **repositories per pipeline** (text-generation,
image-text-to-text, any-to-any), grouped into families. It does not establish the top 100 distinct
families; retain that original-criterion gap explicitly. No scheduler is installed or required by
these scripts; daily operation is an externally invoked command, not evidence of unattended runs.

Before HTTP or native execution, validate positive finite memory, integer limit, and any explicit
previous snapshot path. `--no-engine-binary` disables the optional engine executable lookup and
uses source metadata only. Registration and source absence are observations, never load/chat or
architecture-refusal proof. Public metadata requests have bounded timeouts. Unknown parameter
counts remain unknown. Snapshot output records the sampling boundary and unknown counts.

Coverage requires an explicit `--snapshot`; it never silently selects a historical date. Discover
all row-specific verdict paths under `--receipts`, without a date suffix allowlist. Verdicts are
advisory evidence pointers, including their exact paths, and HAVE/Partial/missing receipts cannot
prove successful load/chat or a cannot-run reason. A family with any fitting or unknown-fit repo
remains `proof required` until the parent supplies checkpoint-specific Engine load, meaningful chat
correctness and source/model identity evidence, or a supported cannot-run disposition. An all-known
non-fitting family may be listed with the snapshot's numerical fit estimate; unknown fit must not
be called non-fitting. A mixed family must retain its fitting and unknown repo identities.

The report includes a machine-readable `--json` companion with every family, exact fitting and
unknown repos/types, discovered verdict paths, and the minimal outstanding evidence. Markdown
escapes public metadata before making table cells. Reports explicitly retain unresolved counts;
listing missing evidence never satisfies the original cannot-run branch. Current raw receipts can
be audited alongside those pointers; no new runtime qualification is inferred from row verdicts.

Validation is CPU-only: fixture HTTP snapshot/repeat/diff and failure cases, then truthful coverage
of known-fit, unknown-fit, historical HAVE and current verdict paths. No model download, inference,
Electron or native build is part of this bounded source change.


## WATCH-1721-TOP100 enumeration contract (2026-11-17)

This next delta preserves the preceding WATCH-1721-CONTRACT receipt byte-for-byte. The snapshot
CLI now enumerates the global official `/api/models?sort=trendingScore&direction=-1` stream, following
only official API Link rel=next cursors. It stops at 100 distinct identified families (configurable
`--families`), true endpoint exhaustion, or explicit page/request bounds. `--limit` is page size,
not family count. Default bounds: 100 rows/page, 20 pages, 120 HTTP attempts including detail
lookups and retries. Each request has a 30-second timeout. Failed pages, repeated cursors, unsafe
links, score-order violations, and bounds are recorded as incomplete intake, never exhaustion.
No global atomic HF snapshot is promised: page timestamps, hashes and cursor boundaries are retained.

Family identity uses declared config.model_type, existing broad architecture grouping rules, and
explicit cardData.base_model relationships. A child's declared lineage is resolved first; multiple
incompatible parents or cycles remain unresolved. Exact unknown config model_type values are
source-declared architecture groups, not repository-name splits. GGUF-only unknown architecture
names are resolved through explicit lineage or an exact matching config.model_type observed in the
intake; punctuation similarity is not identity. Repository names, namespaces and missing lineage
never create families. Source-declared config types can prove an operational architecture grouping,
not an authoritative HF family taxonomy. Keep this taxonomy limit explicit in the full criterion map.

When lineage is unresolved solely because an ancestor has no declared architecture, a repository's
own nonempty config.model_type may supply its operational architecture group. Retain the unresolved
lineage alongside that evidence. This fallback requires every resolved ancestor to agree with that
group; conflicting groups, malformed parent identities, cycles and the recursion bound still refuse
classification. Fully resolved lineage keeps precedence, so derivative-specific labels cannot
inflate an already established family. No repository-name inference is permitted.

The family rank is the first occurrence in the global descending-trending-score intake (maximum
observed repository score; ties keep server order). Metadata is completed through bounded public
model-info requests for missing type, lineage and parameter totals; no weight files or credentials
are read. Only safetensors.total or gguf.total establishes parameter fit; names, active MoE sizes
and disk bytes never substitute. Missing totals remain unknown with lookup result/error/budget reason.
Each identity cites exact repo/revision/field, with its input retained in a URL-keyed response cache.
The cache is immutable within a run directory and retains status, Link, fetchedAt, body and digest;
replay can use `--offline-cache` and performs no HTTP. API continuation links must retain the same
origin, endpoint and ordered query (except cursor). Cache digests are checked before replay.

The snapshot retains all intake rows (including unresolved identities), selected family members,
ranked candidate families, request/page/cache receipts and explicit stop reason. Top-100 selection
is established only when 100 distinct groups are identified, no earlier identity or order gap exists,
and no page error/bound interrupted the required prefix. Terminal exhaustion with fewer groups is
a valid complete endpoint receipt but is not a manufactured 100-family result. Reaching a budget is
not endpoint exhaustion. Coverage reports identity/intake gaps separately from runtime proof gaps;
no runtime HAVE or refusal follows from pagination, source registration or missing evidence.

Targeted fixtures must prove >100 repos are consumed to obtain 100 distinct families, derivatives
with declared lineage do not inflate counts, unresolved names never count, exact page/request bounds,
next-link trust, exhaustion, duplicate repos, score ordering, fit-detail resolution and offline cache
replay. Daily preservation and previous diff remain intact. This child does not implement model ports
or perform checkpoint correctness tests; all runtime gates remain parent-owned.


Official source references for this delta: [Hub API overview](https://huggingface.co/docs/hub/api),
[HfApi.list_models fields and sorting](https://huggingface.co/docs/huggingface_hub/package_reference/hf_api#huggingface_hub.HfApi.list_models),
and [official pagination implementation](https://github.com/huggingface/huggingface_hub/blob/main/src/huggingface_hub/utils/_pagination.py).
`--force` uses a fresh default cache directory; an explicit `--cache` opts into that retained input
set even when resnapshotting. Detail-discovered lineage is re-resolved before any distinctness claim.

Enumeration reserves enough HTTP attempts for its remaining allowed pages before optional detail
lookups. Missing-detail work cannot starve the ranked stream. Broad architecture aliases must match
the start of a declared type (for example, `laya` is not `aya`); unrecognized declared types retain
their exact source label. A budget stop preserves the next cursor and never claims endpoint exhaustion.


## WATCH review P2 corrections (2026-11-17)

The CONTRACT and TOP100 receipt freezes remain immutable. This separate delta changes only request
admission and consistency of retained model-info metadata; no live metadata/runtime matrix is rerun.

Every HTTP attempt, including a retry after 429/5xx, is admitted by requestJSON against the same
single HTTP-attempt counter. A detail request must leave maxPages minus completed pages attempts
available for enumeration while enumeration is active. Cache hits do not consume that allowance.
An exhausted detail allowance records an unresolved lookup and does not consume the reserved page.
The maxPages=2/maxRequests=3 fixture must admit page1, one 429 detail attempt, then page2, with no
second detail attempt. The request adapter owns this ordering; the caller does not pre-authorize retries.

A successful completed model-info response remains the authoritative metadata object for its repo.
Later ranked-list pages may add that repo to intake but cannot replace its detailed revision, type,
lineage or parameter evidence. Ranked-list score/order fields remain sourced separately from the
ranked-list entry so a detail response cannot rewrite trending rank/score. Identity resolution and
emitted rows must read the same retained detail object. A two-page fixture with an earlier child's
parent detail and a later sparse/conflicting parent list row proves the emitted revision/type/total
and identity evidence agree, while its ranking score remains the list response's score.


## WATCH-1721-PIPELINE-IDENTITY next-only contract (2026-11-17)

The existing snapshot CLI remains the sole metadata/identity owner; its pure identity helper admits
only explicit config.diffusers._class_name data as a separate `pipeline:<exact-class>` operational
group. A class is a case-sensitive ASCII identifier matching `[A-Za-z_][A-Za-z0-9_]{0,127}`; no
trimming, coercion, object/array, dotted path, instruction text or remote import/execution is allowed.
No repository/vendor substring or known-class allowlist establishes identity. An absent or invalid
class remains unknown unless existing architecture or lineage evidence already resolves identity.

Fully resolved lineage still wins, followed by the existing own config.model_type and GGUF rules.
A present config.model_type cannot be displaced by pipeline metadata. Pipeline admission applies
only at a lineage-free leaf; it does not add an own-pipeline fallback for missing ancestry. Derivatives
inherit the parents' one agreed group and exact evidence. Malformed parents, conflicting parents,
cycles and the four-node recursion bound retain existing refusal semantics. The existing explicit
own-model_type fallback remains subject to its ancestor compatibility checks.

Rows and derived coverage retain exact class declarations and identity evidence (repo, revision,
field and value), including inherited declarations. Pipeline classes are source-backed operational
groups, not authoritative HF family taxonomy. Pipeline admission grants no engine registration,
fit or runtime acceptance. Fit remains numerical parameter metadata only; coverage still requires
checkpoint-specific correct task output or an evidenced cannot-run reason.

Replay uses the original pinned intake/source metadata through explicit read-only retained cache
paths with offline-cache and no engine binary or quant lookup. Older freezes are immutable. Record
actual reranked 100-group cutoff and unresolved prefix, never subtract the audit's 58 candidates
from the old 279 gaps. Exact top100, taxonomy, fitting checkpoint correctness/refusal and actual
daily operation remain separate original gates. Freeze source pre/post hashes, next-only patch,
replay input/output identities and the unchanged original criterion map for independent review.

## WATCH-1721 pinned public config input (2026-11-17)

An optional `--identity-metadata <json>` supplies at most 128 retained public root config responses
without changing the ranked intake or existing model-info caches. The snapshot CLI owns this input;
its existing identity helper validates each record's exact repo, 40-hex revision, official HF raw URL,
file (`config.json` or `model_index.json`), response text (at most 512 KiB), and SHA256 of that text.
The response must be a JSON object; duplicate repo/revision/file records and malformed input fail
before network or engine access. No file path, remote import, custom code, weight or component graph
is executed. The supplied input document is bounded to 64 MiB and its hash/path/count are retained.

Only a model-info record with the same exact repo and revision may use a supplement. A nonempty
root config.json model_type may fill an absent API model_type; only model_index.json._class_name
may fill an absent API pipeline declaration, under the existing bounded ASCII class rule. A
config.json _class_name can describe an autoencoder or other component and never proves pipeline
identity. Present API declarations keep precedence. Evidence cites the raw file field, exact
revision, URL and raw response hash. The API record itself is not rewritten.

Existing lineage resolution, compatibility fallback, malformed/conflicting parent refusal and
four-node cycle/depth bound are retained. Inherited identities retain the exact root declaration;
leaf pipeline evidence cannot override unresolved ancestry. Missing or mismatched supplementary
metadata remains unknown. This option does not fetch or refresh metadata; a separately bounded,
credential-free metadata capture retains successes and failures. Old caches/snapshots stay intact.
The original daily top100-family and fitting-checkpoint correct-load/chat or supported-refusal
criterion remains open; these operational groups are not authoritative HF taxonomy or runtime proof.
