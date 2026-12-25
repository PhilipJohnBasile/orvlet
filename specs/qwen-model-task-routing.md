# Qwen model task routing

Local model discovery uses the checkpoint's declared task and architecture.
`Qwen3ForGuardModel` is a token classification checkpoint and cannot be offered
as ordinary chat. Generative guard checkpoints retain their causal language
model route. A Sentence Transformers CrossEncoder or LogitScore module is a
reranking checkpoint even when its base configuration says Qwen3ForCausalLM.
Discovery marks it as unavailable for chat and directs the owner to the explicit
native reranker selector. It never silently uses the embedding or chat adapter.
Sentence Transformers pooling metadata also establishes an embedding task when
the base architecture declares a vision language generator, as in Qwen3-VL
Embedding. Supported BERT-family, decoder and CLIP adapters retain their routes;
other pooling checkpoints stay unavailable for chat until their task adapter
validates the checkpoint. A shared base architecture cannot qualify the task.

Task metadata reads are bounded to 1 MiB per JSON file and use existing native
file identity validation. A metadata label establishes the task only; the native
task adapter still validates geometry, weights, tokenizer and memory when used.
The public MLX registry completes Orvlet's Qwen architecture registration before
readiness checks, cache-precision routing or a direct language model load.

Qwen text exports preserve their architecture label. Qwen3.5 dense and MoE text
exports use the ChatML turn marker only when their tokenizer declares it as a
single added token. Registration, discovery and turn-marker repairs do not
qualify an untested checkpoint as accepted model inference.

GGUF context expansion cannot exceed the metadata's admitted runtime ceiling,
even if a caller supplies a larger trained window. This keeps a legacy Qwen
base-context restriction in effect through both initial loading and growth.
