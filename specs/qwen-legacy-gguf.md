# Legacy Qwen text GGUF admission

The pinned llama.cpp revision `a34de8618b25dfc32ee43749db47d767a9f0a25d` (b12015) contains
the original `qwen` graph and converter. Orvlet may admit this actual architecture
without changing its identity or substituting the Qwen2 implementation. Original
Hugging Face folders still require conversion to a complete supported GGUF; Orvlet
does not execute a repository's remote tokenizer code during local inference.

Admission requires full multi-head attention, equal key/value dimensions matching
`embedding_length / attention.head_count`, full even-dimensional NeoX rotary
embeddings, no draft/recurrent layers, and the exact text tensor layout in the
pinned `src/models/qwen.cpp`. This includes the packed QKV weight **and bias** in
every layer, both output tensors, and the feed-forward projections with widths of
`feed_forward_length / 2`. Tensor dimensions are retained only for this architecture,
including metadata-light shards, within the existing bounded GGUF parser. Unknown
or additional head tensors fail admission; a text decoder does not qualify legacy
Qwen Audio or VL encoders. Checkpoints declaring Audio/VL source identity or
multimodal metadata also remain refused until their text-only provenance has a
separate validated adapter. No override label qualifies such a conversion here.

The embedded tokenizer must use the converter's GPT-2 BPE representation and the
existing embedded chat-template requirement remains. Native llama.cpp still owns
validation and loading of the complete token tables, merges, special IDs and model
weights. Structural fixture success does not prove tokenizer or checkpoint quality.

The original Qwen reference implementation applies dynamic NTK and log-n attention
scaling beyond its base sequence length. The pinned native graph lacks those
specific extensions, while converted `context_length` may describe a larger maximum
instead of that base sequence length. The qualified context is therefore
`min(declared_context_length, 2048)`, the conservative base threshold of the reviewed
official legacy configurations. The original file and its metadata are never rewritten.
Larger windows require a separately implemented and evaluated extension.

This bound reaches actual allocations: `LocalMLXModel.inspectGGUF` uses the admitted
context; `NativeMLXEngine.load` limits both explicitly requested and automatic GGUF
contexts to the selected context before batching or generation. Context growth must
also retain the admitted GGUF maximum. F16 KV accounting is ordinary full attention:
`layers * heads * (key_length + value_length) * 2` bytes per token, with no recurrent
state. Tests cover true tensor shapes, all-layer bias/trunk requirements, GQA and
multimodal refusal, and the 2048-token admission bound. A real checkpoint completion
and matching tokenizer/output comparisons remain separate acceptance gates.

Reference behavior and configuration:
[Qwen-7B-Chat configuration](https://huggingface.co/Qwen/Qwen-7B-Chat/blob/main/config.json),
[original Qwen implementation](https://huggingface.co/Qwen/Qwen-7B-Chat/blob/main/modeling_qwen.py),
[Qwen-14B configuration](https://huggingface.co/Qwen/Qwen-14B/blob/main/config.json).
