# Qwen Flash-Next GGUF admission

The bundled llama.cpp revision `a34de8618b25dfc32ee43749db47d767a9f0a25d` (b12015) implements the
`qwen4exp` architecture used by its Qwen3.8 Flash-Next converter. The existing native GGUF loader
owns loading and inference; Orvlet admits that actual GGUF architecture after checking its
distinct cache geometry. An upstream Hugging Face `qwen4_exp` folder does not become a GGUF and
is never renamed to an earlier Qwen architecture.

The checked metadata reader retains only bounded integer arrays needed for compression and
per-layer n-gram embeddings (PLE). Sharded metadata still must match the first shard exactly.
Invalid types, oversized arrays, impossible layer indexes and out-of-range hash-table entries
fail before handing data to llama.cpp.

The normal gated delta network state estimate remains float32 convolution and recurrent state.
Each full-attention layer additionally reserves a single float16 indexer key per token;
compression changes sparse-attention computation but does not shrink the underlying key cache.
If PLE is present, the declared recurrent layer adds its separate float32 convolution history:
`(kernel - 1) * ngram_size * hyper_connection_count * embedding_length * 4` bytes. The pinned
runtime accepts one PLE layer and its integer-index limits remain authoritative. All PLE
checkpoint tensor bytes remain part of the existing conservative model weight reservation.

Admission requires real hyper-connection and indexer geometry plus the corresponding trunk
tensor names. It preserves the existing trained context, user-selected load window, memory
governor, local file identity, tokenizer, chat-template and permission checks. This addition
qualifies metadata and cache reservation; a useful completion from a real compatible GGUF is
still required before claiming checkpoint inference acceptance. Image processing needs the
matching projector and remains a separate task route.
