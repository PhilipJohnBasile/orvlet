# GGUF draft decoding acceptance supplement (parity row 1104)

The shared GGUF implementation contract is in `specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md`. This row's acceptance work is intentionally independent of that implementation and adds real-model coverage for the ledger gap: a GGUF target with a second, compatible GGUF model used as its draft.

## Local fixture contract

Tests use only existing local files and do not download models. Set:

- `ORVLET_ENGINE_TEST_GGUF_TARGET_FOLDER`: a user-selected local GGUF chat-model folder.
- `ORVLET_ENGINE_TEST_GGUF_DRAFT_FOLDER`: a distinct, smaller GGUF chat-model folder with a llama.cpp-compatible vocabulary.
- `ORVLET_ENGINE_TEST_GGUF_INCOMPATIBLE_DRAFT_FOLDER` (optional): a smaller GGUF chat-model folder whose vocabulary is incompatible with the target. This isolates the vocabulary-rejection case from basic self-pair and invalid-depth checks.
- `ORVLET_ENGINE_TEST_MLX_DRAFT_FOLDER` (optional): a cached MLX chat-model folder used to prove cross-format target/draft pairs are rejected.
- `ORVLET_ENGINE_TEST_GGUF_RECURRENT_DRAFT_FOLDER` (optional): a smaller cached recurrent or hybrid GGUF chat model, refused as a draft before either model loads.
- `ORVLET_ENGINE_TEST_GGUF_RETOKENIZED_DRAFT_FOLDER` (optional): a smaller GGUF draft with the target family's token list but different BPE merges (made locally from a cached GGUF by removing merges). llama.cpp accepts the pair; each request must decode target-only with `fallback: "tokenizer"`, the target-only text, no proposals, and the draft still named in status.

The unique native acceptance suite is `GGUFSpeculativeDecodingRow1104AcceptanceTests.swift`.

## Required acceptance cases

1. Load the compatible GGUF pair through `EngineModelHost` using the existing `draftModel`/`draftTokens` contract. Generate the same temperature-zero request once with drafting and once target-only. Text, finish reason, and output token count must match; status must name the selected draft and show acceptance derived from observed proposals.
2. Refuse a target paired with itself, an out-of-range proposal count (0 and 9), a batched load, and (when the optional fixtures are supplied) an MLX draft, a tokenizer-incompatible GGUF or a recurrent/hybrid GGUF. A refusal must never leave status claiming the rejected draft is loaded. The paired request's own `usage` counters (`draft-model`, proposed and accepted tokens) must agree with the status summary.
3. Cancel a long pair-backed `/v1/chat/completions` turn through the Engine's request-id cancellation route. It must end as `request_cancelled` and HTTP 499. A follow-up request through the same loaded pair must complete, keep the configured draft selected, and use fresh request-scoped state.

No speedup claim follows from these tests. A speed claim still needs same-binary, same-target, same-prompt comparisons with drafting off/on and recorded model-file identities, build hash, acceptance counts, and cold/warm throughput. Packaged Electron acceptance remains separate.

## Throughput comparison

`GGUFSpeculativeDecodingRow1104AcceptanceTests.throughputWithAndWithoutTheDraft` runs only when `ORVLET_ENGINE_TEST_GGUF_THROUGHPUT=1` is also set. In one test process (one binary), it loads the target alone and then the pair, sends the same temperature-zero prompts through `EngineModelHost.complete`, and prints one JSON line per load with the first (cold) and the remaining (warm) requests' output tokens, wall-clock seconds and tokens per second, the draft's accepted/proposed counts, and whether every drafted answer equals its target-only answer. It asserts only output equality and observed proposals; the numbers are evidence for the receipt, not a gate. The receipt records the model files' SHA-256 values and the test binary's hash next to the printed lines.

## Fixture provenance

A fixture folder may hold a GGUF converted on this Mac from a locally cached checkpoint with the pinned llama.cpp `convert_hf_to_gguf.py`. The receipt must name the source snapshot, every conversion step and the resulting file's SHA-256; a converted fixture is never described as a published artifact.
