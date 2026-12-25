# Unified 4-Modality Local Embeddings (`LCO-Embedding-Omni-3B / 7B`)

Ledger row `#3277`: unified local 4-modality (`text`, `image`, `audio`, `video`) embeddings using user-placed `LCO-Embedding/LCO-Embedding-Omni-3B` and `LCO-Embedding/LCO-Embedding-Omni-7B` checkpoints, Matryoshka dimension truncation, and a unified local cosine vector index with zero network egress.

This specification complements `specs/mlx-multimodal-embeddings.md` (which remains scoped to the native square CLIP image+text family in the Swift Orvlet Engine).

## Ownership and boundaries

- **Pure shared contract (`packages/shared/src/lco-omni-embeddings.ts`, exported via `@orvlet/shared` and `@orvlet/shared/lco-omni-embeddings`)**: owns model catalog metadata, `config.json` architecture detection, Matryoshka dimension validation and L2-normalized truncation, cosine similarity, memory-fit estimation (`estimateModelFit`), and strict zero-network-egress input validation. Contains zero I/O.
- **Node service & local index (`packages/services/src/embeddings/lcoOmniEmbeddings.ts`)**: owns asynchronous read-only checkpoint discovery, local encoder port admission, the unified 4-modality vector index (`LocalLcoOmniVectorIndex`), and atomic on-disk persistence (`0o600` temp-file + rename).
- **Single compatibility owner**: Each `LocalLcoOmniVectorIndex` instance is bound to exactly one `(modelId, checkpointIdentity, matryoshkaDim, vectorDimension)` tuple. Vectors produced by another checkpoint, model size, or Matryoshka truncation width are never mixed.

## Supported checkpoints and discovery

| Model ID | Upstream repository | Folder slugs | Native dim | Supported Matryoshka dims | Approx weights | License |
| --- | --- | --- | --- | --- | --- | --- |
| `lco-embedding-omni-3b` | `LCO-Embedding/LCO-Embedding-Omni-3B` | `lco-embedding--lco-embedding-omni-3b`, `lco-embedding-omni-3b` | `2048` | `256, 512, 1024, 2048, full` | ~6.2 GB | Apache-2.0 |
| `lco-embedding-omni-7b` | `LCO-Embedding/LCO-Embedding-Omni-7B` | `lco-embedding--lco-embedding-omni-7b`, `lco-embedding-omni-7b` | `3584` | `256, 512, 1024, 2048, full` | ~14.8 GB | Apache-2.0 |

- Discovery scans explicit per-model paths (`omni3bModelPath`, `omni7bModelPath`) and configured local roots (`modelsDirectory`, `ORVLET_EMBEDDING_MODELS`, `orvletModelsDirectory`, `<dataRoot>/models`) asynchronously via `node:fs/promises`.
- A valid checkpoint directory requires (following symlinks via `stat` for weight files and shards):
  - `config.json` (non-empty) matching `lco_embedding_omni` / `lco_omni`, OR a `qwen2_5_omni` / `qwen2_5_omni_thinker` (`Qwen2_5OmniThinkerForConditionalGeneration`) config paired with verified Sentence Transformers pooling artifacts (`modules.json` referencing `Pooling` + `1_Pooling/config.json` configured with `lasttoken` / `last_token` pooling matching the native hidden size).
  - Complete weight files on disk (single `.safetensors` / `.gguf` / `.bin`, or `model.safetensors.index.json` with every referenced shard file present in the directory).
  - Tokenizer metadata (`tokenizer.json` or `tokenizer_config.json`), non-empty `chat_template.jinja`, and non-empty valid JSON object `preprocessor_config.json`.
- Discovery computes measured on-disk weight bytes, `estimateModelFit` against physical memory, honest license attribution from on-disk `LICENSE` / `README.md`, and a hardened deterministic SHA-256 `checkpointIdentity` over `config.json`, `model.safetensors.index.json`, `1_Pooling/config.json`, `modules.json`, `tokenizer_config.json`, `chat_template.jinja`, `additional_chat_templates/sentence_transformers.jinja`, and sorted shard/file names, sizes, and safetensors header bytes (first 64 KiB of each weight shard) so equal-size weight or template edits invalidate existing indexes cleanly.

## Matryoshka truncation and L2 normalization

- Supported Matryoshka targets: `256 | 512 | 1024 | 2048 | "full"`.
- `"full"` retains the checkpoint's full native embedding dimension (`2048` for 3B, `3584` for 7B).
- Numeric truncation takes the leading `d` components (`d <= vector.length`), validates that every component is finite and that the prefix L2 norm is strictly positive, and re-normalizes the truncated prefix to unit L2 length (`||v||_2 = 1`).
- Truncating to a dimension larger than the vector length, non-finite coordinates, or zero-norm vectors fail closed rather than returning `NaN` or zero-padded vectors.

## Unified 4-modality index and cross-modal retrieval

- Modalities: `text`, `image`, `audio`, `video`.
- All four modalities project into one shared unit-normalized vector space of dimension `vectorDimension`.
- `upsert(items)` validates every input under the zero-network-egress policy, encodes items through the local `LcoOmniEmbeddingEngine` port, applies Matryoshka truncation + L2 normalization, computes a deterministic `contentSha256` per item, and stores records in the single unified index.
- `searchByText(queryText, options)` and `search(queryItem, options)` encode the query through the same local engine and Matryoshka target, score every indexed item (across all four modalities by default, or restricted to `options.modalities` when supplied) via cosine similarity, filter by optional `minScore`, and sort strictly by `score DESC`, breaking exact ties deterministically by `id ASC`.
- `saveToDisk(path)` writes the index atomically via a unique staging file (`<path>.<pid>.<uuid>.part` with mode `0o600`, then `rename`, cleaning up on error). `loadFromDisk(path)` validates the payload with a strict schema (including unique finite dimensions matching the compatibility tuple) before restoring entries.

## Zero-network-egress enforcement

- Remote URLs (`http://`, `https://`, `ftp://`, `ws://`, `wss://`, `s3://`, `gs://`, `data:` URIs, `file://` non-local hosts, or protocol-relative `//` references) and malformed base64 payloads are rejected in `sourceUri`, `localPath`, and modality payloads with error code `network-egress-refused` (or strict validation error in both TypeScript and Python via `base64.b64decode(..., validate=True)`).
- Local file references (`localPath`) must be absolute paths without control characters or NUL bytes; the service never fetches remote media.
- Any local runtime invocation sets `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`, clears all outbound proxy variables (`HTTP_PROXY`..`all_proxy`, `NO_PROXY`, `no_proxy`) and `NODE_OPTIONS`, installs a Python `sys.addaudithook` (`socket.connect`, `socket.getaddrinfo`) + `ipaddress`-backed socket guard, and isolates protocol `stdout` from library noise by redirecting model loading/inference `stdout` to `stderr`.
- When `openLcoOmniVectorIndex` is called without a custom `createEngine` callback, it resolves a configured local Python interpreter (`options.pythonPath`, `ORVLET_LCO_OMNI_PYTHON`, `ORVLET_EMBEDDING_PYTHON`, or `{dataRoot}/training/addon.json`) and persistent offline worker `packages/desktop/native/train-worker/orvlet_lco_omni_embed.py` (packaged as `train-worker/orvlet_lco_omni_embed.py`) over stdio JSON-lines using `buildOfflineLcoRunnerEnv` in a detached process group killed on timeout, abort, or `dispose()`, validating returned vector dimensions (`length === nativeDimension` and `Number.isFinite`) and recovering cleanly from aborted initialization. If no Python interpreter or worker script is configured, `openLcoOmniVectorIndex` fails closed with `missing-dependency`.
- Missing checkpoints fail closed with `model-missing`; missing local runtime/encoder fails closed with `missing-dependency`. Orvlet never downloads weights silently and never synthesizes fake random embeddings.

## Verification

- Offline unit and integration tests in `packages/services/test/lcoOmniEmbeddings.row3277.test.ts` verify:
  - Local checkpoint discovery for `LCO-Embedding-Omni-3B` and `LCO-Embedding-Omni-7B`, memory-fit reporting, and `model-missing` / `missing-dependency` refusals.
  - Matryoshka truncation (`256`, `512`, `1024`, `2048`, `"full"`) with exact unit L2 re-normalization and fail-closed bounds checks.
  - Unified 4-modality cross-modal fixture test where a single text query ranks matching `text` notes, `image` entries, `audio` clips, and `video` frames ahead of distractors in one unified local index at both `"full"` and truncated Matryoshka dimensions.
  - Zero-network-egress enforcement refusing remote URLs (`http://`, `https://`, `s3://`) and running cleanly with network egress blocked/monitored.
  - Atomic disk persistence and compatibility-mismatch refusal on reload.
- Real downloaded `LCO-Embedding-Omni-3B` / `7B` checkpoint execution remains a separate hardware-gated acceptance check when weights are placed on disk.
