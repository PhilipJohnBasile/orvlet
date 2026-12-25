# Qwen embedding checkpoint compatibility

This specification extends `orvlet-engine-qwen3-embeddings.md` to the official
Qwen3-Embedding 0.6B, 4B, and 8B BF16 checkpoints. The existing decoder embedding
selection owns immutable checkpoint admission; EngineModelHost remains the sole
owner of selection, request ordering, cancellation, memory, and idle lifetime.
The public MLXEmbedders Qwen3 implementation supplies the architecture. No model
download, remote code, second model owner, or new endpoint is introduced.

The accepted geometries are fixed to the published checkpoint configurations:

| Checkpoint | Hidden | Layers | Query / KV heads | Intermediate | Vocabulary | Positions | Tied embeddings |
| --- | ---: | ---: | --- | ---: | ---: | ---: | --- |
| 0.6B | 1024 | 28 | 16 / 8 | 3072 | 151669 | 32768 | Yes |
| 4B | 2560 | 36 | 32 / 8 | 9728 | 151665 | 40960 | Yes |
| 8B | 4096 | 36 | 32 / 8 | 12288 | 151665 | 40960 | No |

Each uses 128-dimensional attention heads, SiLU, unbiased projections, RMSNorm
epsilon 1e-6, and RoPE theta 1e6. The Transformer, prompt-inclusive last-token
Pooling, and Normalize metadata must agree with the chosen geometry. The 8B
embedding checkpoint contains backbone weights only despite its untied causal
configuration; an LM head is never synthesized or accepted as embedding state.

Admission accepts one `model.safetensors` or a bounded, local
`model.safetensors.index.json` referencing at most eight top-level shards. An
index must map every required tensor exactly once; every shard header must match
its assigned names, BF16 shapes, and contiguous byte ranges. Index total size
must equal validated tensor bytes. Missing, duplicate, extra, traversing, changed,
or unindexed tensor artifacts refuse admission before allocation. Existing local
Hub-cache links retain their resolved-path, inode, size, and modification identity
checks; a retargeted link invalidates the selection.
The total weight limit is 20 GiB and every checkpoint still passes the governor's
actual memory admission. File identities and content hashes cover the index,
all shards, metadata, and tokenizer assets. Revalidation after asynchronous
loading and encoding prevents a changed checkpoint from publishing a vector.

Output dimension, vocabulary bounds, expected tensor geometry, and attention
scratch reservation come from the admitted geometry. Input processing retains
the existing 8192-token native ceiling, raw caller-supplied instruction text,
un-padded causal execution, final-token pooling, and L2 normalization. Longer
inputs require explicit truncation; independent causal windows are not averaged.
The 0.6B content and preprocessing identity is unchanged; its runtime part now
names every exact dependency revision (`orvlet-engine-embedding-runtime-identity.md`),
so vectors made before that change are rebuilt once by Reindex. The larger sizes
use distinct dimension-bearing identities, so their vectors cannot mix with
existing 1024-dimensional indexes.

Qwen3-Reranker checkpoints require paired instruction/query/document prompts and
the softmax probability of the final `yes` versus `no` logits. They are not
embedding checkpoints and are not admitted by this selector. The existing
bi-encoder `/v1/rerank` route may use a Qwen embedding model, but that does not
qualify a Qwen reranker checkpoint. Quantized conversions and Qwen3-VL embedding
packs also require their own verified tensor and preprocessing contracts.

Source checks cover all accepted metadata geometries, tensor shapes, strict
shard/index coverage, malformed artifact rejection, dimension-specific memory
and token bounds, and the unchanged 0.6B behavior. Real checkpoint loading,
Metal execution, numerical reference parity, endpoint selection, cancellation,
and persistence must be recorded separately before runtime qualification.

Primary references reviewed on 2026-10-06:

- [Qwen3-Embedding-0.6B configuration](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B/blob/main/config.json)
- [Qwen3-Embedding-4B configuration](https://huggingface.co/Qwen/Qwen3-Embedding-4B/blob/main/config.json)
- [Qwen3-Embedding-8B configuration](https://huggingface.co/Qwen/Qwen3-Embedding-8B/blob/main/config.json)
- [Qwen3 reranker input and scoring contract](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B)
