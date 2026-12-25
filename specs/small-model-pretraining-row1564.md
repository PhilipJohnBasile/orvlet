# Small-model and tokenizer pretraining experiments

Status: feature contract for parity row 1564. This supplements `specs/train-and-export.md` and
`specs/training-and-creation-capabilities.md`. It adds one bounded experiment type; it does not
claim general model quality, a supported music-generation product, waveform generation, singing or
music-video generation.

## Behavior

Train → Small-model pretraining experiments trains a **byte-level BPE tokenizer** and a **tiny
decoder-only transformer from scratch** on a corpus the user declares a license for, entirely on
this Mac with the Python add-on's MLX. The first supported domain is ABC music notation; a
text-only mode (no domain metric) accepts any UTF-8 `.jsonl` corpus with a `text` field.

An experiment is one Train job of the new kind `pretrain` and uses the same single process slot,
power policy and refusal-when-busy rule as every other Train job. It never uploads data, never
selects an external service and never retries by itself. External compute is out of scope for this
contract: an explicitly selected external route is a separate qualification
(`specs/training-and-creation-capabilities.md`).

### Pipeline and order

1. **Admission.** The request names a license from a closed SPDX allow-list (CC0-1.0, CC-BY-4.0,
   CC-BY-SA-4.0, MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, Unlicense, LicenseRef-PublicDomain).
   A missing or unlisted license is refused before any file is read. Attribution and source text are
   recorded in the frozen manifest; Orvlet does not verify a claim of license.
2. **Frozen splits.** Either one corpus file (`auto`: deterministic hash split into train,
   validation and test, with exact duplicates removed and near-duplicate clusters kept together) or
   explicit `presplit` files. Splits are written once, hashed with SHA-256 and recorded in
   `manifest.json`; nothing later rewrites them.
3. **Leakage check.** Every held-out document is compared with the training documents (and test
   with validation) by exact match and by near duplicate (Jaccard similarity of 6-character
   shingles ≥ 0.8) after ignoring `X:` numbering, `T:` titles, comments and whitespace. Any hit
   rejects the run with `split_leakage` and the matching document IDs; no tokenizer or model is
   produced from leaking splits.
4. **Tokenizer.** Byte-level BPE trained on the training split only. The tokenizer file records the
   SHA-256 of that training split. A supplied tokenizer is accepted only when it records exactly
   this training split's digest. Every document in the first 200 per split must round-trip
   losslessly, and held-out bytes per token must be at least 0.7× the training split's; otherwise
   the run is rejected with `tokenizer_drift`.
5. **Data sufficiency.** Floors (configurable only by the worker's job file, never silently): at
   least 50 training and 10 validation documents, 20 000 training and 2 000 validation tokens, a
   validation split of more than one context window, and at most 4 model parameters per training
   token. These are engineering guard rails for a bounded experiment, not scaling laws. A miss
   rejects with `insufficient_data` and the measured numbers.
6. **Baselines before training.** Held-out loss of the uniform distribution, of a smoothed unigram
   model fitted on the training split, and of the untrained initialization; plus, for ABC, the
   untrained model's notation validity.
7. **Training.** AdamW with linear warm-up and cosine decay, gradient clipping, a seeded NumPy
   sampler for batch offsets, evaluation of the full validation split every `evalEvery` steps and a
   hash-bound checkpoint (weights, optimizer state, sampler state, step) every `checkpointEvery`
   steps. A checkpoint is only loaded when its recorded training-split, tokenizer, architecture and
   seed identities and both file hashes match; otherwise `checkpoint_mismatch`.
8. **Save, then reload.** The final weights and a `config.json` are written to `model/`. The
   in-memory model is discarded, an independent loader re-verifies every identity and hash, rebuilds
   the model from disk and re-measures held-out loss and greedy generation. The run succeeds only
   when the loss delta is ≤ 1e-4 and greedy output is identical (`reload_mismatch` otherwise).
9. **Domain validity (ABC).** The reloaded model samples tunes from the prompt `X:1\n` with a
   seeded sampler. Each sample is scored by Orvlet's strict ABC-subset parser: syntax-valid (all
   required headers, only supported tokens, at least one note), bars-complete (all interior bars fill
   the meter; a pickup and a short final bar are allowed), and playable (both). Up to three playable
   samples are rendered to a Standard MIDI File and to a deterministic mono sine-wave WAV, then read
   back and compared with the parse: note-on events must equal the parsed notes, duration must equal
   the notated duration within one frame, the file must not be silent and the first note's
   zero-crossing frequency must be within 8 % of its notated pitch. The report also records the
   untrained model's rate, the corpus's own validity rate (a validator sanity check), memorization
   (generated tunes equal to a training tune) and a Wilson 95 % interval.
10. **Report.** `report.json` (`orvlet.pretraining-report` v1, runtime-validated by
    `pretrainingReportSchema`) holds identities, split and token counts, architecture and parameter
    count, curves, checkpoints, held-out metrics and baselines, the reload result, domain scores,
    artifact digests, warnings and a fixed `notEstablished` list. A run that overfits records the
    best validation point and a warning when the final validation loss is more than 0.05 above it.

### Reproducibility, stated exactly

With `device: "cpu"` the same corpus, seed and settings produce bit-identical weights and loss
curves (tested: equal model SHA-256 across two runs) and a run resumed from a checkpoint ends with
the same weights as an uninterrupted run (tested). With `device: "gpu"` the same inputs give
held-out losses that agree to about 1e-4 but **not** identical weight bytes (observed: two runs
differed in the fifth decimal of the held-out loss). Reports record the device. Orvlet does not
claim bitwise GPU reproducibility.

## External route (explicit selection only)

`route` is `{kind:"local"}` unless the request names `{kind:"external", providerId, uploadScope:
{approvedFileSha256[]}, budget:{maxCents, acknowledged:true}}`. The schema refuses an external route
that lacks any of the three; nothing infers it from settings, from a missing local Python or from a
previous run.

Orvlet ships **no external provider**. `TrainingSupervisorOptions.externalPretrainingProviders`
defaults to empty, so an external selection is refused with `no_provider_configured` and starts no
job. A host that supplies a provider implements `ExternalPretrainingProvider` (`quote`, `run`).

Admission (`admitExternalRoute`, Main, before a job exists and before any upload) refuses, in order:
1. `no_provider_configured` / `unknown_provider`: the selected provider is not configured.
2. `upload_scope_mismatch`: Main hashes exactly the files the run would send (corpus or
   train/validation/test splits, and a supplied tokenizer; symbolic links and non-files are refused)
   and the approved digest set must equal that set. Extra, missing or changed files refuse.
3. `quote_failed` / `over_budget`: the provider quotes the run for exactly those files and the quote
   must be at most `maxCents`.

**Upload integrity.** After admission and after the job exists, Main copies each approved file into a
private, read-only upload directory (`<job>/upload`) while hashing the bytes it reads; a digest, size
or file identity that differs from the approved one refuses the job as `upload_scope_mismatch` ("changed
after its upload was approved") and the provider is never called. The staged copy is re-hashed
immediately before `provider.run`, and the provider receives only the staged paths (in `files` and in
the request it is handed), never the user's originals. So the bytes that leave the Mac are the bytes
whose digests were approved and are recorded in `route.json`. The upload directory is removed when the
run ends.

**Cancellation.** `ExternalPretrainingProvider.run` receives an `AbortSignal` in its input. `stop` on
a running external job moves the job to `stopping` and aborts that signal; a provider must cancel its
remote run when it fires. Orvlet waits up to a grace period (15 s, `externalStopGraceMs` in tests) for
the provider to settle, then ends the job as `stopped` either way, discards any result the provider
returns later (it writes only into the removed staging directory and is never adopted or attested)
and frees the process slot. A provider that ignores the signal cannot be forced to stop billing by
Orvlet; the Train card keeps the job's provider id visible so the user can check their account. Quit
aborts the signal the same way.

**Train card.** When the build was given providers (`TrainingStateView.externalPretrainingProviders`),
the card shows a "Where to run" choice that defaults to This Mac. Choosing a provider adds "Review
upload and cost", which calls the read-only `planPretrainingUpload` (hashes the files, asks the
provider for a quote, creates no job and uploads nothing) and lists role, file name, size and digest
and the quote. Start stays disabled until the user has reviewed that list, kept a ceiling at or above
the quote and ticked the approval; it then sends the exact reviewed digests and the ceiling. Changing
the provider or the corpus drops the reviewed list. With no provider configured the choice is absent.

Only after admission does the provider receive the approved files and an output directory. Its result
is untrusted: Main applies the same `report.json` schema validation, artifact re-hash and attestation
as a local run, and a charge reported above the ceiling discards the result and fails the job. A
provider error fails the job; Orvlet does not retry. Main writes `route.json`
(`orvlet.pretraining-route` v1: provider id, uploaded file roles/digests/sizes, ceiling, quote) next
to an attested external experiment, shown through `PretrainingExperimentView.route`.

What is tested is this contract and the card's route selection against a stub provider (no network, no account). Real external execution needs an
owner-selected provider account, upload scope and budget and is not claimed.

## Runner route (re-scoped 2026-10-18)

The external route above needs a provider account that Orvlet does not operate. The re-scoped
"external compute" is a **runner environment the user owns** (an SSH host, `orvlet env add`), run
through the runner job layer of `specs/runner-training-jobs-row-1562.md` (pinned host key, approved
upload, runner-side supervisor, verified import). `route` may be:

```
{kind: "runner", environment, expectedIdentity, uploadScope: {approvedFileSha256[]},
 budget: {maxMinutes 1–1440, maxCpuMinutes?, acknowledged: true}, retention: "keep-on-runner" | "delete-after-import"}
```

- The Train card lists every configured runner environment as `runner:<name>` under "Where to run"
  (choosing one sets the device to CPU, since a Linux runner has no MLX GPU). "Review upload" calls
  `planPretrainingUpload` with that id: it hashes the files and returns the runner identity; nothing is
  sent and the quote is 0 cents (a user-owned machine has no charge; the budget is time).
- Admission (`admitRunnerPretrainingRoute`, Main, before a job exists) refuses an environment whose
  identity differs from `expectedIdentity` ("now names … nothing was sent") and an approved digest set
  that differs from the files the experiment would send (`upload_scope_mismatch`).
- After the job exists Main stages and re-hashes the approved files exactly as for the external route,
  then sends them with `inputs/pretrain.json` (the worker config with job-relative paths) and Orvlet's
  worker program to `<folder>/.orvlet/training-jobs/t-…/`, where the runner's supervisor verifies every
  SHA-256 and runs `orvlet_train.py pretrain` with the runner's Python (`ORVLET_TRAIN_PYTHON`) under
  the wall-clock and CPU limits. Main polls the runner's status every 3 s.
- Stop or quit aborts the run: Main asks the runner to cancel (the supervisor stops the process group
  and records `cancelled`) and the job ends `stopped` without keeping anything.
- When the runner reports an outcome with an output manifest (a rejected experiment also exits with a
  report), Main imports `outputs/experiment/` only after the manifest's SHA-256 equals the one recorded
  at the end and every file matches it, then validates `report.json` and attests exactly like a local
  run. `delete-after-import` removes the runner's folder afterwards.
- `route.json` records `kind: "runner"`, the uploaded roles and digests, and `runner` (environment,
  identity, job id, limits, retention, the runner's outcome, wall and CPU seconds, manifest digest,
  whether the runner copy was removed). The card shows it on the experiment.

Restart: a pretraining run's Train job ends with Orvlet like other Train jobs; quitting cancels the
runner's job. Resumable, restart-surviving runner jobs are the row 1562 job list's responsibility.

## Ownership and event order

- Main's `TrainingSupervisor` owns the job, the single process slot and the experiment directory
  `{dataRoot}/training/pretraining/<jobId>/`. The renderer reaches it through `trainAndExport`
  (`startPretraining`, `verifyPretraining`, `removePretraining`) and the existing Train hook; it
  reads experiments from `TrainingStateView.pretraining`.
- The worker (`orvlet_train.py pretrain <job.json>` → `orvlet_pretrain_row1564.py`, with
  `orvlet_abc_row1564.py`) runs with the offline environment and writes into a staging directory
  inside the job's folder. It never writes the authoritative attestation.
- Order: validate request → refuse when busy/power-restricted → verify named input files → worker
  → validate `report.json` against the public schema → move staging into the experiment directory →
  Main re-hashes every artifact the report names and checks the model/tokenizer/split bindings →
  write `attestation.json` → job `completed`. A rejected run keeps its report (and no model) so the
  reason stays visible; the job ends `failed` with the first rejection's message.
- `verifyPretraining` re-attests in Main, then the worker's `verify-pretrain` re-checks from disk:
  every digest, leakage again on the stored splits, tokenizer binding and compression ratio, and the
  reloaded held-out loss against the recorded value. Findings are written to `verification.json`
  and shown on the card; a failure never deletes the experiment.
- Removing a Train job leaves its experiment; `removePretraining` deletes only the experiment
  directory (validated ID, no path input).

## Persistence and compatibility

Additive: a new job kind, three request operations, an optional `pretraining` list on the Train
state and new worker modules. Older builds ignore the field; older job files remain valid. No
adapter, model or prepared-dataset format changes. Experiments contain the user's corpus text (the
frozen splits) and are stored in the private training folder; reports contain hashes, counts and
generated samples' scores, never credentials.

## Limits and non-claims

- Tiny, bounded models (context ≤ 1 024, width ≤ 512, ≤ 8 layers, ≤ 20 000 steps) and corpora
  ≤ 32 MB. This is an experiment harness, not a pretraining platform.
- Valid or playable ABC notation does not establish waveform quality, singing, instrument realism
  or music-video generation. Sine rendering checks notated timing and pitch only.
- Held-out loss on one corpus is not general quality. A license claim is the user's declaration.
- Exact optimizer/RNG/data-cursor resume through the Train UI and distributed pretraining are not
  part of this contract; real external-compute execution is unverified (stub provider only). Worker-level resume from a checkpoint
  is implemented and tested; the Train card does not expose a resume button for experiments.
- The shipped fixture corpus (`tests/fixtures/pretraining-row1564/procedural-abc-cc0.abc`) is
  generated by a seeded grammar written for this fixture and released CC0-1.0. It exercises the
  pipeline; it is not a music dataset and results on it say nothing about natural folk music.
- A real licensed music corpus is used in acceptance without being committed: the IrishMAN validation
  split (`sander-wood/irishman`, revision `30902e69ca45266207f8466e0d04e4bc742c5604`, 2,162 tunes of
  traditional music in ABC; dataset card license MIT, and the card states the tunes are public domain
  and asks for research use), converted by `tests/fixtures/pretraining-row1564/irishman_to_abc.py`.
  The license and attribution are recorded in the experiment's manifest like any user corpus.

## Corpus and tokenizer file errors

Every failure to open or read a named corpus or tokenizer file is a classified rejection, never a raw
exception: a missing file, permission denial, symbolic link (opened with `O_NOFOLLOW`), directory,
non-regular file and oversize file all end the run as `corpus_invalid` (`tokenizer_drift` for a
supplied tokenizer file). Messages name only the file's base name, never an absolute path or an OS
error string.

## Verification boundary

Unit and contract tests prove schemas, parser, tokenizer, splits, leakage, rejection paths,
checkpoint identity, tamper detection and attestation. The supervisor tests start the real worker.
A real-app acceptance (the built Electron app in a disposable profile driving Train → Small-model
pretraining) is the separate gate; see the verification record below for what actually ran.

## Verification record

Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1564/`.

Executed (2026-10-13, Node 26.9.0, anaconda Python 3.14.6, MLX 0.32.2, mlx-lm 0.31.3):
`test_pretraining_row1564.py` 20/20; `tests/small-model-pretraining-row1564.test.ts` and
`tests/train-worker-packaging-row1423.test.mjs` 7/7 (the supervisor tests start the real worker);
`packages/ui/test/trainPretrainingRow1564.test.tsx` 3/3; the four neighboring Train suites 36/36;
`pnpm typecheck`, `pnpm architecture:check` and oxlint clean; the built Electron app drove the card
through train, verify, tokenizer tamper, restart, rejection and delete (7 checks); default-settings
worker runs on GPU and CPU with a numpy re-implementation reproducing the held-out loss within 1e-3,
and two CPU runs with identical weight SHA-256.

Measured on the fixture corpus (900 procedural CC0 tunes, 724/90/86 split, 131 392 parameters,
vocab 384): held-out loss 1.645 (GPU) / 1.648 (CPU) nats/token against untrained 6.452 and unigram
4.648; 27/32 and 30/32 sampled tunes parse, 7/32 and 11/32 fill their bars, untrained 0/32.

Not run: real external-compute execution (the contract is tested against a stub provider only), a real licensed music dataset, a Train UI resume control,
GPU bitwise reproducibility, any waveform, singing or video quality measurement.
