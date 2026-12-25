# Native Qwen3 cross-encoder reranking

The existing rerank route accepts the explicit local model selector
`qwen3-reranker:/absolute/checkpoint/folder`. This selects the native Qwen3
Reranker 0.6B, 4B, or 8B BF16 adapter and returns
`scoring: "qwen3-yes-no-logits"`. Existing configured embedding models retain
their bi-encoder cosine route. An optional `instruction` is accepted only for
the explicit Qwen selector. An unavailable or invalid Qwen reranker never falls
back to cosine or to a chat-generated judgment.

`NativeQwenReranker` owns a single priority-aware, cancellation-safe request queue.
It uses the existing EngineTurnGate and EngineGovernor. After local queue
admission, production requests acquire EngineModelHost's shared native-model
turn contract before any checkpoint inspection or model execution. They release
that turn with the success/failure count after the awaited work finishes;
cancellation never releases the turn while an unjoined model load or forward
pass remains active. This prevents reranking from evaluating MLX concurrently
with chat, embeddings, or native speech. Each accepted request
inspects and loads its local model, scores documents serially, and releases the
model and MLX memory lease before the next request. No model, KV state, or result
cache survives the request. There are at most 16 queued requests. Gateway, API-key,
and LAN caller scopes cannot use the absolute-folder selector because it loads a
local checkpoint; the owner loopback caller is required. No network download or
configuration mutation occurs.

The checkpoint must use a complete official Qwen3 Reranker geometry with
Qwen3ForCausalLM, vocabulary 151669, 40960 trained positions, BF16 tensors, and
the published Transformer + LogitScore CrossEncoder metadata. The metadata's
true and false IDs must be 9693 (`yes`) and 2152 (`no`) and must agree with the
loaded tokenizer. The 0.6B/4B checkpoints use their tied output projection; the
8B checkpoint requires its actual separate `lm_head.weight`. An embedding
backbone is not a reranker. Model-file identities, index assignment, exact tensor
names and shapes, BF16 byte ranges, and a 20 GiB aggregate weight bound are
validated before allocation and rechecked after loading and scoring. Custom
code, foreign quantization, malformed indexes, and incomplete artifacts fail.

For each document the adapter applies the official Qwen reranker prefix,
`<Instruct>`, `<Query>`, `<Document>` content, and non-thinking assistant suffix.
Prefix, content, and suffix are tokenized independently without synthetic BOS/EOS
tokens. Content cannot inject boundary tokens. No implicit truncation drops the
query or assistant suffix. The complete sequence is limited to 8192 tokens;
each field is bounded in bytes, a request accepts at most 64 documents, and the
sum of all document sequences is limited to 32768 tokens.

Each sequence starts with a fresh causal KV cache. Bounded prefill chunks avoid
materializing an entire long sequence's vocabulary logits at once. Only the
final position's two logits are read. The relevance score is the numerically
stable two-class softmax probability `exp(yes) / (exp(yes) + exp(no))`; unrelated
vocabulary logits do not enter the denominator. Non-finite logits or unexpected
tensor shapes fail the request. Scores are ordered descending, with input order
breaking ties. Existing `top_n`, `return_documents`, and usage fields remain
available. Cancellation checks surround loading, chunks, document boundaries,
and publication. Governor leases cover resident weights, load scratch, model
caches, prefill attention, activations, and output logits.

Source tests cover strict metadata/task separation, indexed weights, prompt
boundaries and limits, score stability, endpoint dispatch, and queue cancellation.
Real checkpoint Metal inference and a relevant/irrelevant document ranking must
be recorded separately; source success does not qualify every checkpoint.

Primary contract: [official Qwen3-Reranker usage and scoring](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B).
