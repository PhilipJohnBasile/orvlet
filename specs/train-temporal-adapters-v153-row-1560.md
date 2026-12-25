# Temporal video and joint audio/video adapter training (row 1560)

Extends `specs/train-and-export.md` and `specs/training-and-creation-capabilities.md` (video and audiovisual
training admits exact supported targets, codecs and resource limits). Local-first: nothing is downloaded,
uploaded or run remotely by this feature.

## What is real and what is not

- **Exact public checkpoint (local, qualified).** `Lightricks/LTX-Video` at Hugging Face revision
  `0dfb9a9b26f48256bbafc4e9fa337445ff76dc1c` (LTX-Video 0.9.1, 24.77 GB of bf16 weight files; the transformer is loaded as fp32 for training, T5-XXL as bf16, the VAE as fp32)
  with backend `diffusers-torch-mps-lora`: a LoRA (rank at most 32) on the attention projections
  (`to_q`, `to_k`, `to_v`, `to_out.0`) of the 28-layer transformer, trained with PyTorch on Apple Metal (MPS), Diffusers
  and PEFT, on clips decoded from real mp4 containers (H.264 video, AAC audio) with ffmpeg and ffprobe. The route
  pins the SHA-256 of **every** file it reads; the worker refuses any other file. Orvlet never downloads the weights:
  the user supplies the directory (default `<models>/Lightricks--LTX-Video-0.9.1`, or `modelDirectory` in
  `<training>/temporal-video.json`) and the interpreter (`python` in the same file; PyTorch, Diffusers, PEFT, Transformers,
  sentencepiece, protobuf, NumPy and safetensors are the user's, never installed by Orvlet; the worker refuses an
  interpreter without sentencepiece or protobuf by name, because Transformers 5 needs both to read the T5 tokenizer and
  otherwise fails with an unrelated tiktoken error). When a worker exits non-zero without its own failure line, the
  error names the worker's last stderr line. Clips are small: 192x128 up to 49 frames (at most 512 latent
  tokens), batch at most 4, steps at most 2,000, at most 64 clips.
- **Orvlet reference route (local, qualified).** `orvlet/reference-temporal-denoiser-v1` with `mlx-metal-lora`: Orvlet's
  own tiny deterministic temporal denoiser (8x8 single-channel latent frames, 4 to 16 frames, frame-aligned audio
  features, audio is a model input). It qualifies the admission, alignment, training and reload machinery with MLX and
  is **not** a public checkpoint.
- **LTX-Video on MLX (`mlx-metal-lora`)** stays `unqualified-on-mac` (refused): no MLX LTX trainer was qualified.
- **LTX-Video on CUDA (`diffusers-torch-cuda-lora`)** is `external-only`: the plan is valid for a CUDA host the user
  runs; Orvlet runs nothing there and lists the requirements as unverified planning facts. CUDA kernels and
  bitsandbytes optimizers do not run on Metal; Orvlet does not translate them.
- Any other checkpoint or backend is refused as `unknown-route`; Orvlet does not guess a recipe.

## Ownership

| State | Owner |
| --- | --- |
| Route registry, plan schema, admission and verdict rules | `@orvlet/shared/train-and-export` (pure) |
| Clip file hashing, job directory, worker process, independent reload, qualification record | Main `TemporalAdapterQualificationV153Row1560` |
| Training, held-out evaluation, adapter files | `orvlet_temporal_adapter.py` (add-on interpreter; MLX and NumPy only) |

Requests travel on the existing `trainAndExport` channel as `reviewTemporalAdapterPlan` and
`qualifyTemporalAdapterRoute`. Qualification refuses while another training job is active.

## Admission (`admitTemporalAdapterPlan`)

A plan names the route, target (`local` or `external`), platform facts Main read, clips with alignment facts,
the three encoders and bounded hyperparameters. It is admitted only when every rule holds; otherwise every
violation is returned with a code and the clip id:

- Route known; platform supported for a local target; target matches the route; status not
  `unqualified-on-mac`; external-only routes are never trained locally.
- License on the allowlist (`CC0-1.0`, `CC-BY-4.0`, `CC-BY-SA-4.0`, `user-licensed`), `trainingPermitted`, and
  recorded consent whenever people appear. Clip ids unique. Held-out clips must exist and may not share bytes
  with a training clip.
- Container, frame count (range or 8n+1), resolution, frame rate, audio presence, sample rate and exact
  `samples == sampleRate / fps * frames` alignment per the route. Video, audio and text encoders must equal the
  checkpoint's own.
- Rank, steps, batch and clip count within the route limits; estimated memory at most half of physical memory;
  estimated disk within free disk. External routes return their requirement list and state that the figures are
  unverified planning facts, not measurements.

Main additionally re-hashes every clip file and refuses a mismatch with the declared SHA-256; the worker
hashes again before reading and refuses shape, frame-time (`pts_ms` equal to `round(i*1000/fps)`) or audio
length mismatches.

## Qualification and verdict (reference route)

The worker trains the adapter, then writes `base.safetensors`, `adapter.safetensors`, `adapter.json` and a
report: held-out loss for base, zero-initialized adapter and trained adapter (and per frame), two alignment
controls (audio shifted three frames; frame times reversed), the frozen-parameter check, and a reload that
rebuilds a fresh model from the two files on disk. Main then re-reads the report with a strict schema and
`judgeTemporalQualification` decides, independently of the worker. It requires: held-out improvement of at
least 10%; zero-init adapter identical to base; both alignment controls at least 5% worse than aligned; reload
within 1e-6 of the trained adapter overall and per frame; the adapter changes output; base unchanged. Main runs
`reload` in a **separate** process and compares again, and refuses a reload against a different base file or a
changed adapter file (hash check). The verdict, base/adapter digests and exact limits are written to
`qualification.json`; a failed verdict is recorded as failed and never as qualified.

A clip bundle must be exactly the archive `np.savez` writes. Bytes in front of the archive, after the end record or
inside an end-record comment are refused even when the declared hash was recomputed over the changed file.

## Qualification and verdict (exact public checkpoint, `orvlet_ltx_adapter.py`)

Preconditions Main checks before any worker starts, each refused with its own code and no job directory created:
the interpreter (`interpreter-missing`), the checkpoint copy (`checkpoint-missing`, naming the pinned revision and
size) and ffmpeg/ffprobe in a user-installed location (`decoder-missing`).

The worker (one process per step, Metal device required):

1. Hashes every pinned file. Decodes every clip from its container: stream codecs, size, frame rate, decoded frame
   count, per-frame presentation times (within 1 ms of `i*1000/fps`) and decoded audio at 48 kHz mono (exactly
   `frames x 2000` aligned samples; a trailing partial codec frame is trimmed, more than one codec frame is refused).
2. Retains an **alignment record per clip**: frame times, aligned audio sample count, a digest over the per-frame audio
   windows, and the measured A/V sync offset when the clip carries a sync marker (a one-frame white flash and a 4 kHz
   beep). Audio is **not** a model input for this checkpoint (it has no audio encoder); it is decoded, checked against
   the frames and retained, and a deliberately shifted copy proves the check detects misalignment: the worker re-muxes a
   held-out clip with its audio delayed by three frames and the measured offset must be three frames (within 1).
3. Encodes captions with T5-XXL (bf16) and clips with the VAE (`mode()` of the latent distribution, normalized with the
   VAE's mean/std), freezes the transformer and trains the LoRA with the flow-matching velocity loss, absolute-time
   rotary scale `8/fps`, at most `steps` AdamW steps with gradient clipping.
4. Evaluates on the **held-out clips** with fixed noise and sigmas (0.25, 0.5, 0.75, 0.9): base, zero-initialized adapter
   (must equal base), trained adapter (also per latent frame), the **frame-reversal control** (held-out clips encoded
   with their frames reversed) and the **unmatched-text control** (caption names a different colour), each also against
   the base model.
5. Saves `adapter.safetensors` and `adapter.json` (rank, targets, transformer digest) and a report.

`reload` runs in a separate process: it re-hashes the pinned files, refuses an adapter trained against a different
transformer or whose file hash changed, rebuilds a fresh transformer, loads only the adapter file, re-decodes and
re-encodes the held-out clips and returns the loss, per-frame losses and the held-out alignment records.

`judgeTemporalCheckpointQualification` decides in Main from the report and the reload result: pinned transformer
digest; held-out improvement at least 10%; zero-init equals base; reversed-frames and unmatched-text controls each at
least 5% worse than the trained adapter; reload loss and per-frame losses within a relative 1e-5; adapter changes
output; frozen parameters unchanged; every clip's frame times within 1 ms, aligned audio sample counts and sync offsets
within one frame, at least one measured sync marker; the shifted-audio control measured within one frame of three;
and every held-out alignment record identical after reload.

The first evaluation grid had no sigma above 0.75. With it, the frame-reversal and unmatched-text controls moved by under
3% after 150 steps, so the grid gained sigma 0.9 (where structure and text matter most) before the judged runs; the
thresholds above were not changed afterwards. The receipt records both.

## Not claimed

No joint audiovisual generation: LTX-Video 0.9.1 is a video-only checkpoint, so audio is decoded, aligned and retained
but is not a training input, and nothing here measures lip-sync or audio quality. No generation or sample-quality
evaluation (losses are flow-matching MSE on procedural licensed clips, CC0, encoded by ffmpeg). Wall-clock and memory are
those of the small clips (192x128, 25 frames). External compute is described, never executed.

## Executed

See `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1560/README.md` for exact commands and results.
