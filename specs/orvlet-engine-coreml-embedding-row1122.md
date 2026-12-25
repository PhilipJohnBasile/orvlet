# Core ML embedding side model (parity row 1122)

## Scope

The Engine may use a locally installed Core ML sentence encoder for the embedding model the user
chooses in Settings → Model library → Use for embeddings. This gives small embedding and
bi-encoder rerank requests a path that allows CPU and Apple Neural Engine work while excluding the
GPU. It does not move MLX language-model prefill, decoding or speculative drafting to the Neural
Engine; MLX does not expose that execution path.

The existing `EngineModelHost` remains the only owner of the configured/resident encoder, model
admission, artifact identity checks and request ordering. Core ML is a backend of the existing
embedding selection. It adds no account, network, download, permission, persistence, telemetry or
model-selection state.

## Local artifact contract

A Core ML encoder is an existing supported Sentence Transformers model folder with its normal
`config.json`, `sentence_bert_config.json`, `modules.json`, `1_Pooling/config.json`,
`tokenizer.json`, `tokenizer_config.json`, and required optional tokenizer assets. It contains
`model.mlmodelc` instead of `model.safetensors`. The model must have:

- `input_ids`: int32 multi-array input of shape `[1, max_seq_length]`;
- `attention_mask`: int32 multi-array input of the same shape;
- optional `token_type_ids`: int32 multi-array input of the same shape;
- `last_hidden_state`: float16 or float32 multi-array output of shape
  `[1, max_seq_length, hidden_size]`.

`max_seq_length`, `hidden_size`, vocabulary and supported dense pooling come from the already
validated Sentence Transformers metadata. The folder is rejected if its model interface disagrees.
The existing tokenizer supplies special-token boundaries and exact prompt token counts. Windows
are padded to the compiled model's declared maximum with the configured pad token and a zero mask;
pooling uses only the real tokens. Output is checked for a finite nonzero vector and L2-normalized.
No Python conversion step or runtime download is part of the Engine.

The Engine validates and hashes every regular file in the compiled package and tokenizer/config
inputs. It rejects package symlinks, oversized artifacts, artifact-set changes and post-load
mutation using the same fail-closed model lifecycle as the MLX encoder. The governor reserves the
model and inference scratch estimate before load/inference. Core ML predictions remain under the
existing engine request gate; cancellation is checked before/after prediction and between windows.

## Compute policy and report

The backend sets `MLModelConfiguration.computeUnits = .cpuAndNeuralEngine` for both its loaded
`MLModel` and the `MLComputePlan`. A plan summary accompanies successful OpenAI embeddings,
Ollama `/api/embed`, and `/v1/rerank` responses under the local `orvlet.embedding_execution`
extension. It names the
requested compute-unit policy, model-structure kind, number of inspected operations/layers and the
preferred-device counts exposed by `MLComputePlan` (CPU, GPU and Neural Engine, with unknown usage
counted separately).

The llama.cpp-compatible `/embedding` body remains a JSON array; it carries the same summary in
`X-Orvlet-Embedding-*` response headers so its established body shape is preserved.

The report is explicitly *anticipated placement*: Apple describes a compute plan as an estimate of
the devices preferred for the model's operations. It is not instrumentation of the devices used by
a particular prediction, and a plan with no Neural Engine-preferred operations does not qualify as
ANE placement. Core ML can also run on CPU when a model operation is not supported by the Neural
Engine. The API never claims GPU avoidance beyond the configured `.cpuAndNeuralEngine` policy.

Existing MLX and GGUF response shapes, vectors, token counts, rerank scores and memory handling stay
unchanged; they do not gain a Core ML report. All model identifiers continue to name the configured
Library model, and an HTTP request cannot switch the backend or encoder.

## Failure behavior

Malformed or mismatched Core ML packages are unavailable embedding candidates or fail the same
request with a bounded local error; they do not fall back silently to MLX, another configured
model, network inference or fabricated vectors. A loaded artifact that changes invalidates the
request and encoder. If the plan cannot be produced, Core ML loading fails closed so a successful
response cannot omit the requested placement report.

## Concurrency with the main model

Core ML embedding and rerank requests take the same engine request gate as chat turns. A side-model
request therefore interleaves with GPU decoding instead of running in parallel within one engine
process. Isolation means the side model never unloads, switches or alters the main model, and its
vectors do not depend on main-model activity. It does not mean concurrent Neural Engine and GPU
throughput.

## Verification

Source and unit tests cover compiled-package admission with a fake package marker, Core ML input
padding and token-ID bounds, and plan-summary conversion, including unknown usage with no false
Neural Engine claim. With a mock responder they also cover serialization of the report through
OpenAI embeddings, Ollama `/api/embed`, rerank and the legacy array route.

Env-gated native tests (`ORVLET_ROW1122_COREML_FIXTURE`, `ORVLET_ROW1122_COREML_REFERENCE`) load a real
compiled encoder. They check its Neural Engine-preferred plan, exact token counts and cosine ≥ 0.999
against fp32 Sentence Transformers vectors, refusal of a model whose interface disagrees with its
declared `max_seq_length`, and that `EngineModelHost.embed` carries the loaded encoder's plan into
every completion.

Executed (2026-10-10, receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1122`):

- `swift test --filter "CoreMLEmbeddingEncoderRow1122Tests|CoreMLProfilerTests"` with the fixture
  environment: 19 tests passed. Each of the two route wiring fixes (host completion plan, Ollama
  `orvlet.embedding_execution`) was first reverted and shown to fail its regression test.
- A release `orvlet-engine` build, then `scripts/verify-engine-coreml-embedding-row1122.mjs` with
  all-MiniLM-L6-v2 (Apache-2.0) compiled to `model.mlmodelc` and Qwen3-0.6B Q8_0 GGUF as the loaded
  GPU main model. All 13 checks passed.
  - Plan: ML Program, 395 operations; preferred Neural Engine 152, CPU 9, GPU 0; 234 with no reported
    device usage.
  - Vectors: cosine ≥ 0.99997 against the fp32 reference, with exact token accounting.
  - Rerank: matches the reference scores.
  - Main model: identical greedy output, and the selection is unchanged, while embeddings run.
  - Failure: a package changed after load fails closed.

Not run: per-prediction Neural Engine instrumentation (privileged `powermetrics`/Instruments), so
actual placement remains `anticipated`; MPNet or other encoder families as Core ML; the Electron
Settings flow; the repository-wide typecheck, lint and full Swift suite (controller gate). A
malformed `.mlmodelc` can still crash inside Core ML's own program build, which an in-process loader
cannot catch.
