# Artifact-verified training evaluation reports

Status: feature contract for parity row 1423. This supplements `specs/train-and-export.md` and
does not claim independent task quality, model promotion, or release acceptance.

## Behavior

Fusing a trained adapter into an MLX model may produce a local evaluation report. The report measures
the base model, the trained adapter, and the reloaded fused output on the same held-out split. It is
stored beside the adapter and beside the fused model, can be inspected in Train → Adapters, and can
be exported as JSON through the desktop save-file service.

The worker selects `test.jsonl` when a prepared dataset has one. Otherwise it uses the exact
`valid.jsonl` split produced by the existing single-file path or prepared-dataset handoff. It never
falls back to training rows. It measures up to `validationBatches × batchSize` examples, or the
whole split when `validationBatches` is `-1`; a zero value yields explicit missing measurements.
The report records the full split SHA-256, the measured prefix digest and row count, the training
dataset hash, method, objective-specific metric, sequence limit, batch settings, objective
parameters, and evaluation seed. The evaluation is deterministic for a fixed model, split, and
recorded evaluation settings.

For SFT the metric is held-out token negative log-likelihood. For DPO it is the held-out pairwise
objective against the frozen base reference, with pair ordering seeded to 0. For GRPO it is held-out
exact-match reward using the configured sampling settings and the recorded seed derived from the
training seed. These values describe the selected objective; they are not general task-quality
scores.

Each of the three measurements is an explicit `measured` value or a `missing` reason. Missing,
invalid, or too-small holdout data does not block a normal fuse. The report must show why each
measurement is absent. The report also binds each measurement to the base model tree, adapter file,
and reloaded fused-model tree SHA-256. Main hashes evidence before and after the worker runs and
records measurements only when those hashes are unchanged. If a worker or reload fails, the fused
model remains usable and the report contains explicit missing values; it never converts a failed
measurement to zero.

## Ownership and event order

- Main's `TrainingSupervisor` owns adapter lookup, model resolution, report validation, hashing, and
  local sidecar writes. The existing single `TrainingRunner` process slot owns the fuse and
  evaluation steps; report generation does not create a second job/session state owner.
- The Python worker only loads local model paths, evaluates the provided split, and returns bounded
  numeric measurements. Its environment remains offline and it never writes the authoritative
  report.
- The renderer reads report snapshots from `TrainingStateView` through the existing Train hook and
  exports JSON through `IPlatformService.saveFile`; it does not read the filesystem directly.
- Event order is: validate adapter/base and saved split → fuse to the existing staging directory →
  hash base/adapter/staged artifact/split → reload and measure all three with one deterministic
  measurement configuration → hash them again → Main validates the result and persists a report →
  move the staged artifact into the models folder → confirm the final artifact hash matches the
  evaluated staging hash → publish the report in Train state.
- If any evidence changes during evaluation, all affected measurements are marked missing. A report
  is never presented as artifact-verified from a stale or mismatched hash.

## Persistence and compatibility

Reports use an additive `orvlet.training-evaluation` v1 JSON sidecar. One copy lives inside the
fused model folder; another lives in the adapter folder so the report remains discoverable after
the corresponding Train job is removed. The sidecar contains identifiers, hashes, metric values,
counts, timestamps, and missing reasons, never dataset rows or credentials. Evaluation reads the
existing job's already-private split files and does not create another retained copy of training
data. Removing an adapter removes its report copies; removing a Train job leaves adapter and fused
model report sidecars intact. Existing adapters and models without sidecars remain valid and display
an explicit “No artifact-verified report yet” state.

No existing adapter, model, job, or prepared-dataset schema is rewritten. Unknown report versions,
malformed sidecars, symlinks, and checksum mismatches are ignored for display and cannot be exported
as verified reports. Older adapter records continue to load under the existing compatibility schema.

## Verification boundary

Focused tests must prove report schema validation, canonical file-tree hashing, explicit missing
measurements, split selection and hashing, reinspection after worker completion, stale evidence
rejection, sidecar discovery, and the Inspect/Export caller path. A real local MLX run is a separate
acceptance gate; unit/fake-worker success is not evidence that a model was successfully reloaded or
that its measured value improved.

## Adapter report presentation

Train → Adapters reads Main’s already-inspected report sidecars from each adapter view. The card shows a collapsed report per valid sidecar, with artifact verification, held-out split/count, metric, all three measurements or missing reasons, and exact hash evidence on expansion. JSON export uses IPlatformService.saveFile through the existing platform hook. Invalid reports or reports bound to another adapter/base/hash are omitted; adapters without valid reports show the explicit missing-report state. A valid report with unverified evidence is labeled unverified and cannot be exported as verified evidence.

Canceling the native save dialog leaves the report unchanged. A failed save displays an error even when the platform supplies no diagnostic text.

Main's adapter listing discovers at most 100 regular report sidecars of at most 1 MiB each. It validates the report schema, adapter identity, recorded adapter hash, and dataset hash, then compares the current adapter bytes and managed base/fused model tree hashes. A missing managed model or changed model produces an unverified display snapshot with export disabled. Symlinked, malformed, or adapter-mismatched sidecars are omitted. A fused artifact is resolved by its recorded folder name inside the configured models folder (only names Fuse itself could create, no separators); the base model uses the existing Engine model catalog, consulted only when reports exist. No network fallback or new owner is introduced.

## Fuse production caller

Train → Adapters → Fuse runs the evaluation inside the same Fuse job. Main's supervisor passes the
adapter record and its training job's private `data` directory (the job ID equals the adapter ID);
the export step fuses into staging, calls `evaluateTrainingArtifacts` through the `evaluate` worker
subcommand (`orvlet_train.py evaluate <evaluation.json>`, offline environment, same process slot),
moves the staged model into the models folder, re-binds the report to the final tree hash, and writes
both sidecars. A removed training job, a missing split, a failed worker or a report that cannot be
built or written never fails the fuse: the model is installed and the report (when one can be built)
holds explicit missing measurements. Stopping a Fuse job while it evaluates ends the worker and the
measurements become missing; it does not undo the completed fuse.

## Artifact components, output equivalence and architecture support

The v1 report gains three optional, additive fields. Sidecars written before them stay valid and
show "Not recorded" for each; no stored report is rewritten.

- `components` binds the parts of each model that decide its behavior, hashed by Main beside the
  whole-tree hash, before and after the worker runs (a change marks the report unverified like any
  other artifact change). For the base and the fused model: `config` (`config.json`),
  `tokenizer` (the tokenizer, vocabulary, merges, added/special-token and chat-template files that
  exist), `processor` (`preprocessor_config.json`, `processor_config.json`,
  `video_preprocessor_config.json`), `generation` (`generation_config.json`, with its recorded
  default `temperature` or `null`) and `head` (the output projection: the `lm_head.*` tensors, or the
  `embed_tokens.*` tensors with `tied: true` when the model ties its head to its embeddings). A
  group hash covers the sorted file names and bytes; the head hash covers each tensor's name, dtype,
  shape and bytes, read from the safetensors header and byte ranges. A group the model does not
  have is recorded as absent with a reason, never as an empty hash. For the adapter: its
  `adapter_config.json`. The Inspect card states for each component whether the fused model's hash
  equals the base's.
- `outputEquivalence` compares greedy outputs (temperature 0, argmax) of the base model with the
  adapter applied and of the reloaded fused model, on the first up to 4 measured held-out prompts
  (chat rows: every message before the last assistant turn; prompt/completion and DPO rows: the
  prompt as a user turn; text rows: the first half of the text, at most 32 tokens), up to 32 new
  tokens each, stopping at end of sequence. The worker returns token IDs only to Main's validator;
  the report keeps counts and, per differing prompt, the first differing position, never text.
  Requantizing a quantized base during Fuse can change a token; a difference is recorded as a
  finding and does not by itself change `evidenceVerified`. A failure is an explicit missing
  reason.
- `support` records the base model's `model_type` and `architectures[0]`, whether the add-on's
  mlx-lm can train it (`supported`, `unsupported` or `unknown` when the probe predates this field),
  the mlx-lm version, that the model is usable for inference from the Model library, and whether the
  bundled llama.cpp converter registers the architecture as a text model (`eligible`, `ineligible`
  or `unknown` when the build has no converter). GGUF eligibility is a recorded capability: the
  report does not measure a GGUF file.

The Python probe additionally lists the architectures the interpreter's mlx-lm can load
(`mlxLmArchitectures`: the module names under `mlx_lm/models` and the keys of mlx-lm's
`MODEL_REMAPPING`, read without importing MLX). When the list is known, Fine-tune, Fuse and GGUF
export of an adapter refuse a base whose `model_type` is not in it, before any process starts, with
the reason that the model stays available for inference only. A probe without the list leaves the
existing behavior (mlx-lm reports the error when it loads the model).

## GGUF conversion check

A GGUF export of an adapter (Train → Export → GGUF) produces the same `orvlet.training-evaluation`
v1 report, written beside the adapter and into the exported model's folder, with an additive
`gguf` field. The export job fuses a 16-bit model and converts it with the bundled llama.cpp
converter as before; then, in the same job and process slot, Main runs the worker's `evaluate`
step against that 16-bit GGUF file before the 16-bit Fuse output is removed:

- The worker rebuilds the model from the GGUF file's own tensors. It reads the file with the
  converter's bundled `gguf-py` package, finds each MLX model parameter's GGUF tensor through
  llama.cpp's tensor-name map for the file's architecture, and takes only configuration and
  tokenizer from the 16-bit Fuse output the converter read. A parameter without a 16- or 32-bit
  tensor of the same size refuses the reload. `gguf.tensors` records how many parameters were
  compared, how many are bit-identical to the converter input after casting it to the GGUF type,
  and the largest absolute difference. When any tensor differs (for example Llama's query/key
  permutation), no output is attributed to the GGUF: the measurement and the comparison are
  missing with that reason. GGUF-only tensors without a model parameter (for example generated
  RoPE frequencies) are not compared.
- `gguf.tokenizer` compares the GGUF vocabulary (`tokenizer.ggml.tokens`) with the tokenizer's
  vocabulary by token ID.
- `gguf.measurement` is the held-out metric of the reloaded GGUF, measured with the same split and
  settings as the base and adapter values; `gguf.outputEquivalence` compares greedy outputs of the
  base model with the adapter and of the reloaded GGUF, exactly as for a Fuse report.
- `gguf.source` is the SHA-256 of the 16-bit GGUF, hashed by Main before and after the worker runs.

Main then binds the report to the exported folder (`artifacts.fusedModel` is the folder's tree
hash, which the adapter listing re-verifies). For an F16 export whose final file is byte-identical
to the reloaded GGUF, the top-level reloaded measurement and output comparison are the GGUF's. For
a quantized type the engine quantizes that GGUF afterwards; the quantized file is not reloaded, so
the top-level reloaded measurement and comparison are missing with that reason while the `gguf`
section keeps the 16-bit source's checks. Changed final bytes mark the report unverified. The
report has no `components.fusedModel` for a GGUF export, because its configuration and tokenizer
live inside the GGUF file. Exporting another type into the same folder changes the folder hash and
therefore stops earlier reports of that folder from verifying. A failed check never fails the
export. The reload runs in the add-on's MLX (not llama.cpp's runtime): it shows that the GGUF's
tensors and vocabulary carry the trained model unchanged, not how a particular GGUF runtime
samples from them.

## Verification record (2026-10-11)

Executed (receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1423/`):
the built Electron app in a disposable home ran Train → Adapters → Fuse → Inspect → Export JSON and
Export GGUF → Inspect with a real Qwen3-0.6B-4bit and the real Python add-on (11 checks passed);
Main's real supervisor ran SFT, DPO and GRPO with Fuse and GGUF F16/Q4_K_M exports (all reports
verified, GGUF 310/310 tensors identical); the bundled Orvlet Engine (llama.cpp) answered the
held-out prompts from both exported GGUF files with text identical to the adapter's (4/4 each).
Not run: a real model whose converter rearranges tensors, real processor/generation-config files,
and any task-quality evaluation.
