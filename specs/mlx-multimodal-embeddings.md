# MLX embeddings: image/text embeddings and multimodal reranking

> **Status: implementation added for the bounded local CLIP family described below; native build and
> model execution are not yet verified.** A selected real checkpoint still needs the opt-in
> Apple-silicon semantic acceptance run before the parity row can be marked `Have`.

## Ownership and model boundary

The selected `orvletEmbeddingModel` remains the single embedding-model owner. The engine accepts a
local, unquantized Hugging Face `CLIPModel` with one `model.safetensors` file, matching text and
vision configurations, CLIP tokenizer assets, and a supported square image preprocessor. The
checkpoint's trained text and vision projection heads produce vectors in its shared space. The
engine does not substitute VLM hidden states, captions, downloaded weights, Python code, or model
custom code. BERT/RoBERTa and GGUF sentence encoders remain text-only.

`EngineModelHost` owns selection, loading, memory admission, request-turn admission, cancellation,
and stale-selection checks. The encoder reads only files under the selected local model folder and
validates their file identities after inspection and inference. A request cannot choose, load,
replace, or unload an encoder. A selected text-only encoder reports an unsupported capability for
image inputs.

## Local API

The loopback engine provides `POST /v1/multimodal/embeddings` and
`POST /v1/multimodal/rerank`. Both are protected by the existing API key and `inference` scope.
They are local API routes and are not added to LAN sharing. The loopback request body remains
bounded by the existing 8 MiB local API limit.

An embedding request has a selected `model` and an ordered array of 1–64 typed inputs:

```json
{
  "model": "local-clip-model",
  "input": [
    {"id": "query", "type": "text", "content": "a red car"},
    {"id": "photo-1", "type": "image", "content": "data:image/png;base64,..."}
  ]
}
```

Each input has a unique, non-empty id. Text is non-empty and at most 65,536 UTF-8 bytes. An image
is supplied as a base64 data URL or raw base64 with `mimeType`; URLs are never fetched. Supported
types are PNG, JPEG, GIF and WebP. Existing image byte, source-pixel, decoded-pixel and image-count
bounds apply before image inference. Unknown fields, malformed data, unsupported image types and
unsupported preprocessing settings are refused.

CLIP text uses the local tokenizer and complete windows of at most 75 content tokens, with BOS and
EOS occupying the remaining positions in the supported 77-position context. A batch is limited to
512 text windows and 256 KiB of combined text; overflow is refused rather than silently truncated.
Normalized window vectors are weighted by content-token count, averaged and L2-normalized again. CLIP images use the selected
checkpoint's declared square resize, center crop, RGB conversion, rescaling, and channel
normalization. The CLIP vision and text projection outputs are each L2-normalized. Responses return
ordered ids, types, selected model id, a SHA-256 identity of the consumed checkpoint/tokenizer/
preprocessor files, dimensions and vectors without echoing image bytes.

Multimodal reranking accepts one typed `query` and 1–256 typed `candidates`, all in the same input
representation. It encodes them with the selected checkpoint, computes `(1 + cosineSimilarity) / 2`,
sorts descending, and preserves input order for ties. Its response labels the score as
`clip-bi-encoder-cosine`; it is not a cross-encoder. Image count, bytes and total decoded pixels
remain bounded over the complete request.

Existing `/v1/embeddings`, `/v1/rerank`, Ollama embeddings and `/embedding` retain their text-only
request and response contracts. CLIP can serve their text input through its own text tower.

## Verification and acceptance

Focused native tests cover inference-route permission and priority classification, local image
parsing and remote-URL refusal, typed input validation, tokenizer tail preservation and complete
window boundaries, CLIP candidate classification, rerank ordering and ties, and normalized vector
validation. They do not run a CLIP checkpoint or exercise model swapping during an active request.
No real-checkpoint semantic acceptance test has run. Source tests do not establish model semantic
parity; that remains a separate gate requiring an already-present local checkpoint on supported
Apple silicon.
