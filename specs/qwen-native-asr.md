# Native Qwen3 speech recognition

The Orvlet Engine uses its existing Apache-licensed `CLabGGUF` audio interface to
run locally selected Qwen3-ASR GGUF decoder/projector pairs through Metal. This
adapter is original Orvlet code. It does not copy the earlier project's separately licensed
`NativeSpeechModel.swift` and adds no Python or Swift package dependency.

## Ownership and admission

`NativeQwenASRSelection` validates a single decoder and a single audio projector,
records both SHA-256 digests and file identities, and derives the decoder cache
cost from bounded GGUF geometry. The decoder must use `qwen3vl`, the projector
must use `clip` with the `qwen3a` audio encoder, and their hidden dimensions must
agree. Vision projectors, shards, chat-only models and mismatched pairs fail
before native loading. The C++ loader additionally validates ASR special tokens.
Weights are limited to 8 GiB. The existing `EngineGovernor` admits persistent
weights, transient loading space and per-request cache/scratch reservations.

`NativeQwenASRModel` owns the loaded pair. It serializes access to its native
pointer; the existing speech host owns selection and request ordering. A load
or transcription cancellation signals the C++ control and joins the producer
before its pointers and memory leases may be released. A changed selected file
is an error, never an implicit reload or a switch to Apple recognition.

The authenticated owner selects a folder explicitly with the model identifier
`qwen3-asr:/absolute/checkpoint-folder` on `/v1/audio/transcriptions`. The existing
`EngineSpeechHost` owns the FIFO speech queue. `EngineQwenASR` takes the existing
engine model turn while it validates, loads, transcribes and releases the pair;
it retains no second model slot. Each request releases its model when finished.
API-key gateway and LAN callers, including a request with the no-load header,
cannot choose a local filesystem folder. No model is downloaded automatically.
The speech queue allows at most 16 waiting jobs. Queued cancellation removes
the job immediately and releases its private upload without waiting for the
active recognizer or speech synthesis job. All speech jobs use the same queue
priority so admission remains FIFO.

The current C interface detects the spoken language but cannot force one.
A Qwen request with a language hint fails before loading. Apple recognition and
Whisper retain their explicit selectors and language behavior. Unknown or
invalid Qwen selectors never fall back to Apple recognition. JSON, verbose JSON
and text responses use the existing transcription contract.

## Audio and results

Only local files are decoded. The existing Apple audio inspection enforces 0.1
seconds through 10 minutes, 8–192 kHz and at most eight channels. Conversion
produces finite mono 16 kHz PCM, processed in nonoverlapping windows of at most
30 seconds with no sub-0.1-second final window. Truly zero PCM yields an empty
transcript. Audio recognition uses no Speech permission or network request.

The model's `language …<asr_text>…` output supplies the detected language;
unknown or mixed languages report `und`. The explicit `<|nospeech|>` sentinel
produces an empty result. Malformed UTF-8, unresolved control tokens, truncated
generation, invalid PCM and native failures are errors. No word timings,
subtitle alignment, diarization or translation are inferred from window bounds.
The returned `LocalTranscript` uses the real decoded audio duration.

The adapter does not turn the Qwen3-ForcedAligner into a transcription model or
claim Qwen Omni/TTS support. Those have distinct processing and output contracts.

## Verification

Pure and audio tests cover pairing admission, transcript parsing, window bounds,
PCM conversion, cancellation and malformed inputs. An opt-in real-model test
loads a selected decoder/projector pair, transcribes known speech and checks
the actual text. Only that executed test can qualify a checkpoint on this Mac;
source availability or passing parser tests does not establish model inference.
