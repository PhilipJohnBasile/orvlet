# Local MLX multimodal embeddings and reranking (row 1044)

## Decision and ownership

The Orvlet Engine's selected `orvletEmbeddingModel` remains the only embedding-model owner. CLIP dual-encoder folders become a second supported kind of native embedding model alongside the existing text-only sentence encoders. The same loaded CLIP checkpoint produces text and image vectors in its trained shared projection space. Chat VLM hidden states and generated captions are not substitutes for that projection.

`EngineModelHost` owns model selection, memory admission, loaded weights, request-turn admission and selection-generation checks. The encoder itself owns only immutable model files/tokenizer/preprocessor plus its current in-memory weights under the Host's existing lease. HTTP parsing belongs at the Engine boundary. The renderer and Main do not parse or retain image bytes.

## Supported model boundary

- Accept local CLIP dual-encoder safetensors folders with `model_type: clip`, one `CLIPModel` architecture, one unsharded `model.safetensors`, valid text and vision configs, CLIP tokenizer assets, and a supported image preprocessor configuration.
- Load no model code, Python pickles, downloaded artifacts, or remote files. The user's existing model selection and license information remain authoritative.
- Hash and file-identity-check all files that affect weights, tokenization, or preprocessing. Refuse unsupported config, quantization, missing tensor, shape mismatch, changed files, and non-finite or zero vectors.
- Keep BERT/RoBERTa and GGUF embeddings text-only. An image request against those selections returns a clear unsupported-capability error.

## Local API

`POST /v1/multimodal/embeddings` accepts 1–64 ordered typed inputs:

```json
{
  "model": "local/clip-model",
  "input": [
    {"id":"q","type":"text","content":"a red car"},
    {"id":"image-1","type":"image","content":"data:image/png;base64,..."}
  ]
}
```

An image `content` can be a base64 data URL or raw base64 with `mimeType`. Only image/png, image/jpeg, image/gif and image/webp are accepted. URLs are never fetched. Existing image byte, pixel, count and request-body bounds apply before model work. Text is normalized and encoded using CLIP's tokenizer in complete 75-token windows (the model's BOS/EOS occupy the remaining two positions); one request has a 512-window total and 256 KiB combined-text cap. Window vectors are token-count weighted and L2-normalized. Images use the selected checkpoint's supported resize, center-crop and RGB normalization settings. Returned vectors include the input id/type, selected model id, checkpoint/tokenizer/preprocessor SHA-256 identity and dimension; the endpoint does not echo image data.

`POST /v1/multimodal/rerank` accepts one typed query and 1–256 typed candidates in the same representation. It embeds them in one batch with the selected CLIP checkpoint and ranks by `(1 + cosineSimilarity) / 2`, descending; ties retain candidate input order. The response names the model and scoring method `clip-bi-encoder-cosine`. This remains a bi-encoder, not a cross-encoder. Existing `/v1/embeddings` and `/v1/rerank` text-only request and score contracts remain unchanged.

Both routes use the existing inference permission, selected model identity, cancellation, turn gate and stale-selection defenses. Like text rerank and CLIP classification, each request registers with the request-id cancellation registry: a caller may name it with `x-mtplx-request-id` and cancel it with `POST /v1/mtplx/cancel/{request_id}`, and a client hangup cancels it too. The Host checks cancellation before every input, so a cancelled request stops at the next input boundary and answers `499 request_cancelled`. A completed result is claimed before it is written, so a cancel that loses that race reports `cancelled: false`. While a request holds the embedding turn the Host reports `busy` and the request meter records its admission. Changing the embedding selection while a request waits or runs refuses its result. No request chooses, downloads, swaps or unloads a model.

## Verification

Focused Swift tests cover route permission and priority classification, typed request bounds, local-only image parsing, tokenizer tail preservation and complete window splitting, CLIP candidate classification, normalized-vector validation, and deterministic rerank ordering. They do not cover native model weight loading, model-selection races, request cancellation during MLX execution, or real-checkpoint retrieval semantics. Until a compatible local CLIP checkpoint runs on a supported Apple-silicon host, source tests are not a real-model `Have` receipt.

The real-engine gate is `scripts/verify-engine-multimodal-embeddings-row1044.mjs`, run under `sandbox-exec` with outbound network denied except loopback, against a built `orvlet-engine` and a local CLIP checkpoint. It compares every native vector with an independent float64 NumPy forward pass (`scripts/reference-clip-numpy-row1044.py`, using the checkpoint's own tokenizer and image-processor settings) at absolute tolerance 0.001, checks cross-modal top-1 ranking against labels that come from the source image names, exercises invalid-media and request refusals, and cancels a running request by id and by hangup. The row 1044 receipt records the exact checkpoint and results.

Remote and file image URLs are refused explicitly before checking raw-base64 media types. Error messages do not echo the supplied URL.
