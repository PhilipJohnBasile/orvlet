# Original Hugging Face Whisper checkpoint intake

The frozen batch is rank 389 `openai/whisper-tiny` at
`169d4a4341b33bc18d8881c4b69c2e104e1cc0af`, rank 226 `openai/whisper-base` at
`e37978b90ca9030d5170a5c07aadb050351a65bb`, and rank 123 `openai/whisper-small` at
`973afd24965f72e36ca33b3055d56a652f456b4d`. Their original single F32 Safetensors
files contain 167, 245 and 479 tensors. The previous native reader accepted only
CTranslate2 `model.bin`; a user selecting these original folders received a refusal.

## Behavior and ownership

The same `WhisperCheckpoint` now admits the original dense, tied-output
`WhisperForConditionalGeneration` graph from one `model.safetensors`, `config.json`,
`generation_config.json`, `preprocessor_config.json`, `tokenizer_config.json` and
`tokenizer.json`. It opens files read-only. It downloads nothing, executes no remote
code, and writes no converted checkpoint. CTranslate2 intake remains available on
the same path. An ambiguous folder containing both weight formats is refused.

`EngineWhisperHost` remains the sole owner of loaded models, memory reservations,
idle release and the existing exclusive speech model turn. No task/session state or
new API route is introduced. Work runs on the public MLX GPU device inside that
existing turn. The resident reservation includes the original weights, existing
speech scratch allowance and shape-derived extra fused projection/zero-bias bytes;
the latter remains reserved conservatively while the model is held. CT2 adds zero
fusion allowance. The original checkpoint identity includes every
required metadata file so replacement triggers the existing reload boundary.

## Original graph and admission

Admission validates the full original tensor name/shape/dtype/range set before
creating neural arrays, including all encoder/decoder layers, convolution weights,
learned positions, norms, feed-forward weights, attention projections and the tied
decoder embedding/output matrix. It refuses custom code, quantization, shards,
adapters, unsupported geometry/activation/front-end declarations and incomplete
heads. Numeric dimensions/ranges reject booleans, nonintegral and nonfinite
values; explicit optional boolean flags must be actual JSON booleans. F32 is the original batch format; no alternate format is qualified here.

The existing execution representation uses fused attention projections. Original
Q/K/V or K/V tensors are concatenated in that order in memory without changing their
stored values. Whisper has no K-projection bias; its absent term is exactly zero,
not an initialized learned parameter. The output projection remains tied to the
original decoder token embedding. An independently stored output head is refused.

The original generation configuration supplies language IDs and suppression lists;
special token IDs must match the original byte-level vocabulary. The HF vocabulary
must form one complete token/ID bijection covering `0..<vocab_size`, including a
valid no-speech token. Negative, out-of-range, boolean or fractional IDs and conflicting
base/added token mappings are refused. Identical token-and-ID overlaps between the
base vocabulary and added tokens remain valid. This stricter admission applies only
to the HF path; existing CT2 behavior retains its scope.

The front end must
declare 16 kHz mono, FFT 400, hop 160, 80 mel bins, 30-second/3,000-frame windows and
zero right padding. Dither must be omitted or declared as finite numeric zero;
the native front end does not apply dither, so a nonzero or malformed declaration
requires a different adapter. Existing greedy transcription, no-speech handling, cancellation,
30-second segmentation and API refusal behavior retain their documented scope.
Beam search, temperature fallback, translation, word timestamps and broad benchmark
parity are not added by this intake change.

## Validation and acceptance boundary

Model-free tests validate exact frozen metadata/header shapes and mappings, missing
or extra tensors, wrong dtype/ranges, incompatible configuration/front-end/token IDs,
the absent K bias, Q/K/V order, ambiguity, changed metadata identity and existing CT2
behavior. CPU-only synthetic tensor tests may verify fused projection values.

The opt-in original-component test reads a frozen CPU reference and the identical
PCM WAVs. It verifies reference hashes and records complete native F32 arrays for
the frontend, encoder, prompt logits and two cached decoder steps. The fixed
absolute encoder/logit bound is 0.001. The whole frontend uses a 0.002 bound for
reference values above 0.2 and 0.03 otherwise; earlier selected-bin tests do not
establish this whole-array comparison. It checks both isolated components fed
original intermediates and the encoder and greedy transcription fed native
features. Original token sequences and outer transcript text must match exactly.
Numerical failures remain in a fresh receipt and do not widen these bounds. The
test is explicitly skipped unless its private reference environment is supplied;
ordinary source tests neither download weights nor create reference results.
The test process must explicitly set `MLX_ENABLE_TF32=0` before initialization,
matching `EngineMain`'s existing full-precision default; test bundles bypass main.

The native frontend evaluates the 400-point real FFT on the selected MLX device
after applying the periodic Hann window. This replaces the dense DFT matrix. It
preserves reflect padding, frame geometry, Slaney filters, power and log scaling.
The original comparison must be rerun with its existing limits after this change.

Source and data-only tests establish intake and mapping behavior. Final checkpoint
acceptance still requires original CPU feature/encoder/decoder/logit references and
the same frozen audio through the native graph, scoped transcript/quality evidence,
offline API execution, cancellation/repeat/cleanup, actual app selection/persistence,
and request-associated accelerator evidence on recorded hardware. No model is
promoted because its header or source tests pass. Root owns serialized model/GPU/app
execution and the combined release.

Primary sources are the exact model artifacts above, the checked-out public
Transformers Whisper implementation, and OpenAI's MIT-licensed
[Whisper audio front end](https://github.com/openai/whisper/blob/main/whisper/audio.py)
and [encoder-decoder](https://github.com/openai/whisper/blob/main/whisper/model.py).


## Second-convolution experiment and production rollback

A bounded original Hugging Face F32 second-convolution experiment lowered
stride-2, padding-1 windows to `[input, tap]` with public MLX matmul and unchanged
weights and bias. The actual frozen combined-build run did not qualify it: tiny
passed 13 of 16 original checks and base passed 14 of 16. Both still failed the
0.001 encoder bound; their worst errors were 0.0014367103576660156 and
0.0016918182373046875. Tiny also lost one previously passing encoder case.
Matched-input convolution errors did not improve consistently. All transcripts
and decoder comparisons passed, which does not excuse encoder failures.

Production therefore restores the prior public MLX conv1d path for both original
Hugging Face and CTranslate2 checkpoints. The exact candidate arithmetic moves to
a test-only WhisperModel extension for future diagnosis. No model owner, endpoint,
cache, fallback, device, trained tensor or admission rule changes. First
convolution, GELU, positions, attention, decoder and frontend stay unchanged.

The experiment remains an unqualified numerical hypothesis. The two-thread CPU lowering reproduces
four frozen original convolution outputs exactly, including the original CPU
operation on saved native input. CPU lowering does not establish native GPU
arithmetic or complete encoder accuracy. The opt-in matched-input test must call
the retained test-only candidate function and preserve all baseline/candidate arrays.
The integration owner must bind original artifacts, unchanged fixtures, source,
loaded test image and MLX dependencies before and after execution. Earlier failures
remain immutable; no expected array or numerical bound changes.

The full original tiny and base tests remain required at the existing 0.001
encoder/logit and frontend, cached decoder and exact transcript criteria. A local
convolution pass cannot replace these whole-graph checks. No checkpoint, runtime,
performance, app, offline or accelerator acceptance follows from this proposal.
