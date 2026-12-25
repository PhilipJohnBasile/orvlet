# Audio adapter training with provenance

Status: feature contract for parity row 1558. This supplements `specs/train-and-export.md` and
`specs/training-and-creation-capabilities.md`. It qualifies exactly one local route; every other
audio, voice and music route is listed as unsupported with its reason, not hidden.

## Scope

- **Qualified route `local-mlx-whisper-lora`**: LoRA fine-tuning of a Whisper-family speech
  recognizer (MLX, `mlx-audio` model code) on licensed paired audio and transcripts. Feature identity
  `whisper-log-mel-80@16000`: 16 kHz mono input, 80-bin log-mel, the model's own tokenizer.
- **Unsupported, with reasons**: `local-speech-synthesis-adapter`, `local-music-generation-adapter`
  (no local model with a verified training loop, codec binding and reload path is qualified) and
  `external-hosted-voice-fine-tune` (not run by this build). A hosted route never reports local
  weights: its artifact locality is `hosted-only` and `exportsLocalWeights` is false.
- Voice cloning and synthesis training additionally need a recorded consent reference from the
  speaker. Recognition training uses `voiceConsent: "not-a-voice-clone"`.

## Manifest (`orvlet.audio-training-manifest` v1)

One JSON file next to its audio. Every clip carries: id, relative file path (no absolute paths, no
`..`), SHA-256, container, sample rate, channels, duration, transcript (and optional lyrics and
timing), source `speakerId`, `sessionId` (recording session/chapter/take group), `split`
(`train`, `validation`, `test`) and rights (SPDX-style license from a fixed list, rights holder,
optional source URL, voice consent). The manifest declares the task, a transcript normalization
(`as-is` or `lowercase`, applied to training targets and to scoring references) and the held-out
policy (`speaker-disjoint` or `session-disjoint`).

## Admission (pure, `admitAudioTrainingManifest`)

All rejections are collected. Codes: `route-unsupported`, `task-route-mismatch`,
`duplicate-clip-id`, `missing-rights`, `voice-consent-missing`, `unsupported-container`,
`undecodable-audio` (the worker's `inspect-audio` could not open or fully decode a file, or a FLAC/WAV
file decodes to fewer frames than its header declares; reported per clip, never as a whole-run
failure), `incompatible-codec` (sample rate or channel count differs from the route's feature identity, declared or actual; Orvlet never resamples
silently), `missing-transcript`, `empty-training-split`, `empty-heldout-split`, `split-leakage`
(identical audio digest, identical normalized transcript, or a shared speaker/session per the
held-out policy), `hosted-weights-claim`, plus `manifest-invalid` and `audio-evidence-failed` raised
by the runner.

## Run (Main, `runAudioAdapterTraining`)

0. A signal that is already aborted ends the run (`aborted`) before any file is read or worker
   started; it is also checked before every worker, and before provenance is written.
1. Parse and admit the manifest. Resolve every audio path with `realpath` (symlinks followed) and
   require the result inside the real manifest folder; verify its digest. Then run the worker command
   `inspect-audio` (header read only, no decode, no resampling) and require the real container, sample
   rate and channel count to equal both the manifest and the route feature identity; a mismatch is
   `incompatible-codec` or `unsupported-container`. `inspect-audio` also fully decodes every file once
   and reports an error per clip (`undecodable-audio`) for garbage, empty or truncated audio even when
   its SHA-256 matches the manifest. Self-declared metadata is never trusted. The
   worker's decoder also refuses anything but 16 kHz mono instead of resampling or downmixing.
   Nothing starts on rejection. Only regular files are hashed (`audio-evidence-failed`, "not a regular
   file"): a named pipe or device in the manifest folder is rejected at once instead of blocking the read
   forever past cancellation.
1a. Before any audio is read, the model folder must exist, be a folder and hold `.safetensors` weights and
   a tokenizer; otherwise the run returns `failed` at stage `model` with a message naming the folder
   (never a thrown filesystem error).
2. Hash the model weights and tokenizer and the staged split files (the evidence).
3. Run the worker (`orvlet_audio_train_v153_row1558.py`, offline, isolated interpreter flags, minimal
   environment, bounded time) in separate processes: evaluate the base model on the test split, train
   the adapter, **reload** the adapter in a fresh process and evaluate, fuse into a standalone model
   folder, **reload** the fused folder and evaluate.
4. Re-hash the evidence (model, tokenizer, split files and every audio file) and the artifacts. A changed model/split or an artifact that differs from the
   worker's report voids the run and no provenance is written.
5. Write `provenance.json` (`orvlet.audio-training-provenance` v1): route, locality, artifact
   locality, corpus manifest digest, per-split clip counts, speaker and session ids, licenses and a
   digest of clip digests, the **consent record**, the **held-out evidence** (speaker and session
   overlap computed from the clips, not from the declared policy), the **model identity**
   (id, revision, revision source, weights and tokenizer hashes), adapter/fused hashes,
   base/adapter/fused measurements, the paired comparison and explicit limits.

### Consent record

`consent` binds the manifest's voice consent to the artifact: `requiredForTask` (synthesis and
cloning), `status` (`not-applicable` when every clip is `not-a-voice-clone`, `recorded` when every
clip carries `speaker-consent-recorded` with a reference, `mixed` otherwise), one entry per source
speaker (distinct consent values, the consent references, clip count) and a SHA-256 over the sorted
`clipId, speakerId, consent, reference` lines. A run whose task needs consent and whose clips do not
all carry a recorded consent never reaches provenance (admission rejects it first; the record builder
also refuses).

### Model identity

`model.id` is a repository-style name, never a filesystem path. `model.revision` is, in order of
preference: the 40-hex commit of a Hugging Face `snapshots/<commit>` folder
(`huggingface-snapshot`); the commit in `.cache/huggingface/download/*.metadata`
(`huggingface-download-metadata`); the `revision` of an `orvlet-model-source.json` file in the model
folder (`model-source-file`, `{schema: "orvlet.model-source", repo, revision}`); otherwise a content
digest `sha256:<digest over every top-level file name and hash>` (`content-digest`), which pins exactly
the bytes used and is recorded as such, never as an upstream commit.

### Paired comparison

For adapter versus base the run records, over the same held-out clips, the normalized and the exact
WER change with a 95% paired bootstrap interval (2000 clip-level resamples, fixed seed) and whether the
whole interval is below zero (`significant`). A change whose interval includes zero is reported as not
significant.

The worker never writes provenance and has no network access. The existing single `TrainingProcess`
supervision, parent-death watchdog and environment rules are reused.

## Surface

- Train request `trainAudioAdapter` (`routeId`, absolute `manifestPath`, absolute `modelDirectory`,
  `name`) is answered by `TrainingSupervisor`, which uses the interpreter chosen in the Python add-on
  (its `audioTraining` capability must be ok: `mlx`, `mlx-audio` and `miniaudio`; otherwise the request is refused with the capability's reason before any file is read). One run
  at a time; it refuses while a Train job or another audio run is active. Output lives in
  `{dataRoot}/training/audio-adapters/<name>-<time>/` (`adapter/`, `fused/`, `work/` split files,
  `reports/` worker results, `provenance.json`). The run is not a Train job-list entry and is not
  resumable; closing the window aborts it.
- Managed environment: the Python add-on's **Create environment** action has an option to include
  speech training, which installs the pinned audio packages (`mlx-audio`, `miniaudio`, `cffi`,
  `scipy`; no audio-device library) with the same `--no-deps --only-binary` rules as the training
  packages. The probe reports `mlx-audio` and `miniaudio`; `assessPythonProbe` yields an
  `audioTraining` capability and the audio run refuses an interpreter without it, naming what to
  install. Installing is an explicit click and the only network step.
- Train → Audio adapter card: choose manifest and model folder through the existing file choosers,
  press **Check and train**. It shows Main's rejections, failure stage or measured word error rates and
  the output folder. The route list shows unsupported routes with their reasons.

## Measurements

Word error rate over the held-out split with greedy decoding: **normalized** (Unicode NFKC,
lower-case, punctuation removed) measures what was said; **exact** compares the transcript convention
too. Normalized WER is the intelligibility measure; exact WER shows whether the adapter learned the
corpus transcript convention. Neither is a general quality score, and a six-word difference on a few
hundred words is not a significant improvement; reports say so.

## Not covered

Train job-list integration, pause/resume, speech synthesis and music training (no local model with a
verified training loop is qualified; the criterion's future case needs one supported route), external
hosted fine-tunes (owner-only: needs a provider account and a paid key), and live microphone or
voice-clone recording with a consenting speaker (owner present). The packaged, notarized or installed
`/Applications` app was not run.
