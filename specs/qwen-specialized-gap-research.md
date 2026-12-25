# Qwen specialized runtime audit — 2026-10-06

This audit selects concrete native integration paths for the universal Qwen
requirement. Availability in an upstream repository is evidence for a port,
not acceptance of that model in Orvlet. The installed-app inventory contains
468 official Qwen repositories; model families, artifact formats and tasks
must remain separate when reporting support.

## Immediate native ASR integration

Orvlet already ships the `CLabGGUF` audio loader/transcriber, including the Metal
audio projector. The new original Orvlet `NativeQwenASRModel` adapter connects
that ABI to bounded local PCM and `LocalTranscript`. It requires no dependency
update. The earlier project's `NativeSpeechModel.swift` is absent from its explicit Apache
relicensing list and was not copied.

The primary llama.cpp conversion is
[`ggml-org/Qwen3-ASR-0.6B-GGUF@928ab958557df9aa2ef1c93e0e83c7ad0933fae2`](https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/tree/928ab958557df9aa2ef1c93e0e83c7ad0933fae2):

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `Qwen3-ASR-0.6B-Q8_0.gguf` | 804749248 | `bca259818b50ca7c4c05e9bdb35a5dc04fa039653a6d6f3f0f331f96f6aa1971` |
| `mmproj-Qwen3-ASR-0.6B-Q8_0.gguf` | 214392480 | `41a342b5e4c514e968cb756de6cd1b7be39eff43c44c57a2ef5fc6522e36603d` |

The base [official Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)
is Apache-2.0. Its decoder has hidden width 1024 but 16 attention heads of
dimension 128: requiring hidden width to equal projected attention width would
incorrectly reject the 0.6B model. The projector's output width must still match
the decoder's hidden width. Qwen3-ForcedAligner uses a different output task;
ASR generation does not qualify forced alignment.

## Qwen3.8 Flash-Next

The [official config](https://huggingface.co/Qwen/Qwen3.8-Flash-Next/blob/de4b8e4d43b917e7706784d8bb445c9af86a3540/config.json)
declares `qwen4_exp` / `qwen4_exp_text`: 48 layers, hidden width 2560, 512 experts
with top 10 routing, 24 attention heads, two KV heads, Gated DeltaNet and
sparse attention. Additional state includes four residual streams, a rank-320
mixing projection, a 2048-token sparse indexer budget, and three-token hashed
PLE with 128 table partitions. A Qwen3.5 or Qwen3-Next alias would omit required
computation.

**The existing Orvlet llama.cpp pin already implements this architecture.**
[`src/models/qwen4exp.cpp@07fc586e`](https://github.com/ggml-org/llama.cpp/blob/07fc586e385fd1f6b79366130ff77f1b53d957ec/src/models/qwen4exp.cpp)
contains the actual hyper-connections, sparse indexer, recurrent/PLE state and
MTP handling; `src/llama-arch.cpp` registers `qwen4exp`, and
[`conversion/qwen4exp.py`](https://github.com/ggml-org/llama.cpp/blob/07fc586e385fd1f6b79366130ff77f1b53d957ec/conversion/qwen4exp.py)
contains conversion support. The shortest native path is a dedicated Orvlet
GGUF admission and memory model for that existing decoder. Its auxiliary index
cache and PLE state must be counted; adding the name to the full-attention
allow-list is insufficient. A converted checkpoint still needs a real load,
generation, cancellation and bounded-context test.

For MLX reference work, current
[`mlx-vlm@4f4634bb`](https://github.com/Blaizzy/mlx-vlm/tree/4f4634bb813c0298cb1467bed2e957526c71d0b4/mlx_vlm/models/qwen4_exp)
has text/image/video support and a separate MTP extractor. Its cache contract
requires an auxiliary QSA index state; it refuses simultaneous continuous QSA
batching and quantized KV cache. The
[PipeNetwork implementation](https://github.com/PipeNetwork/qwen38-flash-next-mlx/tree/0352280b927a731fd35276ac622ef2f28da5c936)
supplies reference-parity checks for nonzero-centered RMSNorm, seed-1234 n-gram
hashing, causal sparse prefill and raw checkpoint key conversion. Those are
useful regression obligations for a Swift port. Neither Python implementation
is a bundled native Orvlet runtime.

## Native MLX audio path for remaining speech variants

[`mlx-audio-swift` v0.1.5](https://github.com/Blaizzy/mlx-audio-swift/tree/dbe5eaac964e8257785f9d015c81f819a38016a8)
is MIT and uses Swift 6.2. Its manifest accepts MLX Swift 0.30.6..<1,
mlx-swift-lm 3.32.3..<4, swift-transformers 1.1.6..<2 and
swift-huggingface 0.8.1..<1. Orvlet's MLX 0.31.6 and transformers 1.3.4 lie in
those ranges, but its revision-pinned mlx-swift-lm resolution and the entire
selected product graph still require an actual compile.

The
[ASR implementation](https://github.com/Blaizzy/mlx-audio-swift/blob/dbe5eaac964e8257785f9d015c81f819a38016a8/Sources/MLXAudioSTT/Models/Qwen3ASR/Qwen3ASR.swift)
exposes `Qwen3ASRModel.fromModelDirectory(URL)` for local loading and
`generate(audio:language:)` / `generateStream`. A separate
`Qwen3ForcedAlignerModel` implements word alignment. Local-directory loading
is the appropriate Orvlet boundary; upstream Hub loading must not introduce
implicit downloads.

The
[Qwen3-TTS module](https://github.com/Blaizzy/mlx-audio-swift/tree/dbe5eaac964e8257785f9d015c81f819a38016a8/Sources/MLXAudioTTS/Models/Qwen3TTS)
implements Base 0.6B/1.7B, CustomVoice 0.6B/1.7B and VoiceDesign 1.7B.
Its text/speaker conditioning, reference waveform/transcript, speaker encoder,
codec predictor and speech tokenizer provide a native port path beyond the
existing single Core ML CustomVoice checkpoint. Public batched generation is
not implemented there. Adding the package alone would not connect Orvlet's
selection, install, memory, cancellation or HTTP output paths.

## Omni, images and Drive

[`mlx-vlm` Qwen3 Omni](https://github.com/Blaizzy/mlx-vlm/tree/4f4634bb813c0298cb1467bed2e957526c71d0b4/mlx_vlm/models/qwen3_omni_moe)
has separate thinker, audio tower, vision tower, talker, codec and audio output
implementations. Its spoken-output path consumes thinker hidden states, not
just a completed text string. Existing Qwen3 ASR and Core ML TTS therefore do
not together implement Qwen3 Omni. These Python modules are a port reference.

[`mflux` Qwen Image](https://github.com/mflux-community/mflux/tree/9b9fd43aae32909dec9d313b7ecf5342aa3d05f2/src/mflux/models/qwen)
provides original-generation and editing references. The separate
[Qwen Image 2.1 implementation](https://github.com/mflux-community/mflux/tree/9b9fd43aae32909dec9d313b7ecf5342aa3d05f2/src/mflux/models/qwen21)
uses a block-causal diffusion transformer, 64-channel VAE and Qwen3-VL text
encoder, with its own mask and text-cache semantics. Orvlet's Flux2 Klein text
encoder is not a drop-in replacement for either full image pipeline.

The [official Qwen Drive source](https://github.com/QwenLM/Qwen-Drive-1.0/tree/28091c1532e869bc7aee91fc0aef6b3e6fd0b2e0)
keeps a Qwen3.5-4B VLM and adds planner and BEV perception heads. The planner
produces 50 three-dimensional future trajectory points at 10 Hz through an
iterative expert; the perception code includes CUDA operations. Reusing the
VLM can qualify visual questions after checkpoint conversion, but planning
needs a native expert port, scene-input contract and measured trajectory
outputs. Neither chat completion nor repository registration proves those
specialized tasks work on Apple hardware.

## Image judging and prompt rewriting

The [Qwen Image Bench judge](https://huggingface.co/Qwen/Qwen-Image-Bench) is a
Qwen3.6 vision model that evaluates a generated image against hierarchical
criteria and returns structured scores. It is not a diffusion model. Native
vision registration can be a loader candidate, but acceptance must exercise
the official rubric, reasoning and JSON score outputs.

The [T2I prompt enhancer](https://huggingface.co/Qwen/Qwen-Image-2.1-PE-T2I)
and [I2I prompt enhancer](https://huggingface.co/Qwen/Qwen-Image-2.1-PE-I2I)
are Qwen3.5 vision-language fine-tunes with shipped system prompts. They return
prompt and aspect-ratio instructions for a separate diffusion pipeline. The
I2I path also needs reference images and mutually exclusive ratio fields.
Their public cards specify the Qwen Research License; registration or ordinary
chat generation does not qualify their structured task or downstream pixels.
Pinned revisions and README hashes are recorded with the inventory.
