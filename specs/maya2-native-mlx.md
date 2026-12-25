# maya2-native on MLX (row 2717)

`maya-research/maya2-native` (Apache-2.0) is a streaming text-to-speech model for Assamese, Bengali, English, Gujarati, Hindi,
Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil and Telugu. Its published engine is PyTorch and CUDA only. Orvlet runs the model
on Apple Silicon with its own MLX port, written from the model card, `maya3_config.json` and the open reference source
(github.com/MayaResearch/maya2-native, Apache-2.0). No weight, tokenizer or codec is downloaded by the port.

## What is ported
`tools/maya2-mlx/maya2_mlx.py` (embedded in the CLI as `maya2-source.ts`, kept identical by a test and `scripts/sync-maya2-source.mjs`):
- prompt for a named voice: `<|lang:xx|>` + tokens of `{Name}: text` + `<|audio|>`; the speaker anchor of a nulled speaker is added to the
  `<|audio|>` position;
- Qwen3-1.7B backbone (mlx-lm, fed input embeddings), cb0 head with 2049 classes (2048 = end of audio), sampled at temperature 0.9,
  top-k 64, presence penalty 0.8 over the last 12 frames, with the reference's controlled stop (minimum length from the text-length prior,
  stop on end-of-audio, probability 0.35 or cumulative hazard 0.6);
- DepthV2: 31 levels, eleven weight groups, speaker cross-attention over the learned null memory, temperature 0.7, top-k 64;
- frame feedback: the 32 code embeddings summed, divided by sqrt(32) and RMS-normalised (epsilon of bfloat16, as the reference serves);
- Mimi codec (32 codebooks, 12.5 Hz, 24 kHz) from mlx-audio, loading the kyutai `tokenizer-e351c8d8-checkpoint125` checkpoint from the model
  folder's `codec/` or the local Hugging Face cache only.
Not ported: cloning from a reference recording (ECAPA speaker encoder and in-context prompt), text normalisation, classifier-free guidance.

## Converted 8-bit checkpoint (row 2415)
The same `maya2-native` route also takes mlx-audio's conversion of the model (for example `aruntemme/maya2-native-mlx-8bit`, Apache-2.0:
8-bit affine backbone, unquantized depth decoder and speaker paths). The CLI recognises it by `config.json` declaring `model_type` `maya2`
next to `model.safetensors`, `voices/voices.json` and `backbone/config.json`; the helper then loads it with mlx-audio's own Maya 2 model
(`mlx_audio.tts.utils.load_model`, which applies mlx-audio's text normalisation) and passes `--voice` and `--language` through as
`voice` and `lang_code`. The Mimi codec is still read from the local Hugging Face cache only (`HF_HUB_OFFLINE=1`, network refused).

## Surfaces
- CLI: `orvlet speech say --route maya2-native --model-dir <folder> [--voice Ahana] [--language hi] --text ... --out file.wav`.
- Settings → Voice → Local speech models: the "Maya 2 Native folder" row (`localSpeechMaya2ModelPath`) and, in the maya2-native card,
  "Try Maya 2", which speaks a Hindi sentence in the Ahana voice through `synthesizeLocalSpeech` (route `maya2`).

## Verification
Unit: `apps/orvlet-cli/packages/cli/test/speech-maya2-row2717.test.ts`. Real runs: receipts under
`docs/parity-workstreams/receipts/row2717-20261109-q-build-a/` (synthesis, Whisper round trip, CLI and app runs).
