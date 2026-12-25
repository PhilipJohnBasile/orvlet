# Qwen native family runtime acceptance

`scripts/verify-qwen-native-family-acceptance.py` exercises an explicitly selected
Orvlet Engine executable through its real private control channel and
authenticated loopback HTTP endpoints. It generates an ephemeral control token
and sends it only through standard input. The token is excluded from saved
output. The process uses isolated engine state and scans the supplied model
directory and an explicit cache home. The runner requests no downloads and
does not modify model checkpoints or the normal Orvlet profile.

Each requested case has its own recorded terminal result, response payloads,
elapsed time and failure details. A missing checkpoint or fixture fails the
requested case. It is never counted as a successful skip. Results are written
after every case so interrupted runs retain completed evidence. The executable
SHA-256, model catalog, fixture hashes, model download receipts and command
configuration bind the result to the tested inputs. Stderr is retained with a
bounded size; standard-input credentials are never logged.

The runner covers small/large Qwen3, Qwen3.8 27B (`mlx-community/Qwen3.8-27B-4bit`), Qwen1.5 and Qwen2 MoE MLX text models, Qwen2.5 (Coder 0.5B Instruct), Qwen3 and Qwen3.5
GGUF models, tokenization round trips, Qwen3.5 image and video inputs, Qwen3
decoder embeddings (official BF16 safetensors and the official Q8_0 GGUF, same checks), Qwen3 reranking and native Qwen3-ASR. Model identifiers come
from actual discovery; specialized ASR/reranker tasks use their explicit local
folder selectors. Each chat family is unloaded before another loads.

Text cases require reversible tokenization and a small arithmetic answer judged
by reference-runtime parity: where a reference runtime's greedy answer on
identical weights is recorded in the runner (`REFERENCE_ARITHMETIC`), the case
passes when the answer matches that recorded reference answer or the
mathematically correct digit, and the receipt records which one matched
(`arithmeticJudging`). A checkpoint's own wrong greedy answer, reproduced
identically by the reference runtime, is not an engine failure. Cases with no
recorded reference answer keep the correctness gate (the correct digit).
The Qwen3 GGUF thinking case additionally requires an actual reasoning channel
and a correct final answer within a 256-token budget. Its separate fast-mode
case keeps the same parity gate. A fast-mode answer matching neither the
recorded reference answer nor the correct digit is retained as a failure even
when thinking produces a correct answer; modes are never silently changed
inside a failed request or replaced by another model.

One numeric tolerance applies to the text gate, and no other: a greedy
next-token mismatch against the reference runtime counts as a pass only as a
recorded 1-ULP bf16 near-tie. The runner records the evidence side by side
(`REFERENCE_NEAR_TIES`, with its source): at the first divergent step, the
reference runtime's winning logit and that same runtime's logit for the token
the engine chose. The mismatch passes only when both logits are recorded and
they differ by at most one bf16 ULP at the winning logit's magnitude — the
bf16 spacing of the winning logit's binade, derived from the float
representation (bf16 carries 8 significand bits), never a fixed constant —
and the engine's visible answer is exactly the recorded answer of the
engine-choice branch. A qualifying case carries the distinct verdict
`pass (1-ULP near-tie)` in the receipt, with both logits, the gap and the ULP
recorded. A larger gap, or a mismatch without both recorded logits, still
fails. This tolerance covers only the recorded divergence; it does not widen
the correctness gate, the reference-parity gate, or any other check.
The unsupported-family case refuses the first `unsupported` Qwen catalog entry
(an ASR GGUF requested as chat). The no-native-port-family case needs a Qwen
family that has no native runtime at all: the `qwen3-tts` fixture folder
(`mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16`, `model_type` `qwen3_tts`). It
requires that folder in the catalog as `unsupported` with a reason naming
`qwen3_tts`, a load refused with an error naming `qwen3_tts`, an idle engine
with no loaded model afterwards (nothing ran in its place), and the entry
unchanged in the catalog.
The cancelled case starts a streamed generation, disconnects the client
mid-stream, and then requires the engine to leave no loaded model after unload
and to answer status again (terminal-state check).
Vision cases require different correct responses to red and blue images and
correct identification of a red video. The embedding case checks finite unit
vectors and a relevant passage outranking an unrelated one. The reranking case
checks finite probabilities and the correct passage ranked first. The ASR case
checks known spoken phrases, detects English, rejects a language-forcing option
the ABI does not implement, and verifies that a rejected option does not prevent
a later valid transcription.

The synthetic audio, red/blue pixels and red video live in a separate fixtures
folder with content hashes. `scripts/prepare-qwen-native-family-fixtures.py
--fixtures-root <dir> [--model <folder>]...` generates them (macOS `say`, `ffmpeg`)
and downloads the named checkpoints (`qwen35-vision`, `qwen3-asr`,
`qwen3-embedding`, `qwen3-embedding-gguf`, `qwen3-reranker`, `qwen2-moe`, and the text checkpoints
`mlx-community--Qwen3.8-27B-4bit` and `qwen35-gguf` — `unsloth/Qwen3.5-4B-MTP-GGUF`
`Qwen3.5-4B-UD-Q4_K_XL.gguf` — and `qwen3-tts`,
`mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16` at `1eccf1cb…`) at pinned revisions into
`<dir>/models`, verifying each file against its Hub LFS SHA-256 or Git blob ID
and writing the download receipts the runner records. Official embedding and reranker checkpoints are
downloaded ahead of the runner, pinned to exact Hub revisions and verified
against repository file hashes. This preparation is distinct from runtime
execution; the runner itself requires only Python's standard library.

Use `--list-cases` to inspect names and repeated `--case` options to select a
bounded subset. `--binary`, `--fixtures-root`, `--cache-home`, `--output`,
`--timeout` and `--total-timeout` make the inputs and time limits explicit.
The runner terminates only its own spawned process group after graceful input
closure, then termination, then a bounded kill if necessary.

A passing case establishes only the named checkpoint, format, modality and
request path. It does not qualify every size, quantization, Qwen Omni, image
generation, Drive planning, voice synthesis, model quality, performance,
notarization or the graphical user interface.
