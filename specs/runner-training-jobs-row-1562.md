# Training jobs on a user-owned runner (row 1562, re-scoped 2026-10-18)

Status: specified 2026-10-18 before implementation. Re-scopes the "external" half of
`specs/external-training-jobs-row-1562.md` from a hosted fine-tuning provider account (which Orvlet,
a local-first product, does not operate or buy) to a **machine the user owns**: a Linux or macOS host
reached over SSH through a runner environment the user configured (`orvlet env add`, Settings →
Environments; `specs/cloud-environment-profiles.md`, `specs/cloud-runner-sessions.md`). The hosted
flavor in the earlier spec stays as it is; this adds a second, provider-free route. Every rule of
`specs/train-and-export.md` (Main owns jobs, validated IPC, no telemetry, no hidden network) applies.

## Goal and boundary

The user picks one of their runner environments, reviews exactly which files would leave the Mac
(names, sizes, SHA-256, the runner identity), approves that upload, and sets a wall-clock limit (and
optionally a CPU-time limit). Orvlet uploads the files, the runner's own Python runs Orvlet's own
train worker, and the user can watch, cancel, restart Orvlet without losing or duplicating the job,
keep or delete the runner's copy, and import the outputs, which are kept only after they match the
runner's SHA-256 manifest and validate as a LoRA adapter of the requested shape. Nothing happens until
the user acts: there is no default runner, no provisioning, no account, no cost and no automatic
fallback from or to the local route.

Out of scope: provisioning or buying machines, GPU drivers on the runner, installing Python packages
on the runner (the user's runner has Python with `mlx`/`mlx-lm`; on Linux `pip install "mlx[cpu]"
mlx-lm`), and any upload other than the reviewed files.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Runner environments (host, port, folder, ssh config, variables) | The user's CLI profile file, read-only here | `~/.orvlet/cli/runner-environments.json` |
| Upload reviews and their staged data files | Main (`RunnerTrainingServiceRow1562`, in `TrainingSupervisor`) | `{dataRoot}/training/runner/v1/reviews/` |
| Jobs, events, imported outputs | Main | `{dataRoot}/training/runner/v1/jobs/<uuid>.json` and `jobs/<uuid>/outputs/` |
| The running job | The runner's supervisor (`orvlet_runner_job.py`) | `<environment folder>/.orvlet/training-jobs/t-<12 hex>/` |
| Admitted adapters | The adapter Library | `{dataRoot}/adapters/<id>/` |

Local directories are `0700`, files `0600`, writes are atomic (private staging file, then rename), all
I/O is asynchronous. The renderer holds only the projection returned through `trainAndExport`
(`runnerTraining` in the result).

## Connection and identity

Every operation is one `ssh` process through the shared runner-environment code
(`@orvlet/shared/node/runner-environments`): `BatchMode=yes`, `StrictHostKeyChecking=yes`,
`UpdateHostKeys=no`, no agent or X11 forwarding, `ClearAllForwardings=yes`. OpenSSH refuses a host
whose key differs from the user's `known_hosts` before authentication. The runner identity is
`ssh://<host>[:<port>]/<folder>` (`runnerIdentity`). A review records it; a submission must carry the
same identity typed or confirmed by the user, and Main re-reads the environment and refuses
("now names … nothing was sent") when it was edited since the review. Every later operation on a job
checks the recorded identity again. All remote paths are `<folder>/.orvlet/training-jobs/t-…/…`
with safe characters only; values are single-quoted.

The runner's Python is `ORVLET_TRAIN_PYTHON` from the environment's variables, else `python3`.

## Workload `sft-lora`

The only workload in this slice: LoRA (or DoRA/full, as the shared hyperparameters allow) supervised
fine-tuning of a Library chat model with Orvlet's own worker (`orvlet_train.py train`), unchanged.

Review (`reviewRunnerTrainingUpload {environment, workload: {kind: "sft-lora", model, datasetPath,
hyperparameters}}`) sends nothing. Main validates the dataset (`readTrainingDataset`), writes the
deterministic train/validation split into the review's private folder, writes `train-job.json`
(relative paths: `inputs/model`, `inputs/data`, `outputs/adapter`) and lists:

- `inputs/model/*`: the model folder's `*.json`, `*.safetensors`, `*.txt`, `*.model`, `*.tiktoken`,
  `*.jinja` files (no code files);
- `inputs/data/train.jsonl`, `inputs/data/valid.jsonl` (if any), `inputs/train-job.json`;
- `program/orvlet_*.py`: the train worker's top-level modules, including the supervisor.

Each with bytes and SHA-256. The **upload digest** is SHA-256 over the sorted lines
`<name> <sha256> <bytes>\n`; it is the single value the user approves. At most 8 GiB.

## Submit, event order and duplicate safety

`submitRunnerTrainingJob {reviewId, uploadSHA256, confirmIdentity, approveUpload: true, budget:
{maxMinutes 1–1440, maxCpuMinutes?}, retention}`:

1. Refused before any network use when: the review is unknown or consumed (single use), the digest
   differs, the identity differs, the environment changed, or a staged data/job file changed.
2. The job record is written in `submitting` with a fresh runner folder name `t-<12 hex>` and the
   review is marked consumed, **before** the first SSH command.
3. Prepare: the runner folder is created with `job.json` (argv, limits, `stdinStop`) and
   `inputs.json` (name → SHA-256, bytes); an existing folder is refused (exit 3).
4. Upload: each approved file is streamed through `ssh … cat > <name>.partial`, hashing the bytes
   actually sent; a size or digest different from the approved one deletes the partial copy and
   fails the job. Then `mv` to the final name. Model and program files are re-hashed during this
   stream; data files were re-hashed in step 1.
5. Verify: the runner's supervisor hashes every file against `inputs.json`; any difference fails the
   job and removes the folder. Any failure in steps 3–5 ends the job `failed` ("Not started") and
   removes the partial folder; nothing ran.
6. Start: `orvlet_runner_job.py start` creates `start.lock` atomically (`mkdir`) and detaches
   (double fork, `setsid`). A second start of the same folder prints `already-started` and starts
   nothing. A lost answer (connection or timeout) marks the job `submission-unconfirmed`; Orvlet never
   sends the start again and reconciles from the runner's status: `running` or an outcome is adopted,
   `prepared`/`missing` fails the job ("did not reach the runner; nothing ran").

A new run needs a new review and approval, so a duplicate job can only come from a second approval.

## The runner's supervisor

`orvlet_runner_job.py` (standard library only, Linux and macOS) runs the argv with `cwd` = job
folder, a new session/process group, stdout to `progress.jsonl`, stderr to `stderr.log`, and a stdin
pipe it keeps open (end of input means "stop" to the worker). It writes `status.json` atomically:
`running` (supervisor pid, child pid, start, deadline), then exactly one outcome:

- `succeeded` (exit 0), `failed` (other exit), `cancelled` (a `cancel-request` file or SIGTERM to the
  supervisor), `timed-out` (wall clock passed `maxMinutes`), `cpu-limit` (`RLIMIT_CPU` = `maxCpuMinutes`
  on the training process: SIGXCPU at the soft limit, SIGKILL 30 s later).
- A stop (cancel or wall-clock limit) first writes `stop` to the worker's stdin (it checkpoints and
  exits), then SIGTERM to the process group after 60 s, SIGKILL 10 s later. The group is killed when
  the child exits, so no training process outlives the job.
- On any outcome it writes `manifest.json` (every regular file under `outputs/`, relative name,
  bytes, SHA-256; links and other kinds are listed as refused) and records the manifest's SHA-256,
  wall and CPU seconds in `status.json`.

`status` adds the last 20 progress lines and stderr lines, and reports `lost` when `status.json` says
`running` but the supervisor process is gone (a reboot). The CPU limit covers the training process;
processes it spawns have their own limits (documented, not hidden).

## Following, budget, cancel and restart

- Main polls followed jobs (`running`, `cancelling`, `submission-unconfirmed`) every 10 s and on
  Refresh; a failed poll records an event and waits for the next tick. Progress (iteration, train and
  validation loss, trained tokens) is parsed from the progress lines; nothing else is copied.
- The runner enforces both limits. As a second fence, Main asks the runner to stop a job still
  `running` three minutes after its deadline.
- `cancelRunnerTrainingJob` records the request and `cancelling`, writes the cancel request and then
  reads the status; the runner's outcome wins (`cancelled`, or `succeeded`/`failed` if it finished
  first). Cancelling an ended job is refused.
- Restart: when Main starts, a job still `submitting` is reconciled once: the runner folder `missing`
  or `prepared` (never started) fails the job ("was not started and is not sent again") and removes a
  prepared folder; anything started is followed. `running` jobs are followed again from the runner's
  current state; nothing is ever started twice. `lost` and `missing` end the job `lost`.

## Retention and import

- `retention` is `keep-on-runner` (the job folder stays until the user presses **Remove from runner**)
  or `delete-after-import` (removed right after a verified import). Remove is refused while running.
- `importRunnerTrainingOutputs` (succeeded jobs only) reads `manifest.json`, refuses it unless its
  SHA-256 equals the one the runner recorded when the job ended, streams each listed file with a byte
  cap, and refuses the import unless every file's size and SHA-256 match. The adapter must be a
  structurally valid safetensors LoRA of the requested rank (`inspectLoraSafetensors`) and its
  `adapter_config.json` must name the requested rank, scale and layers. Only then is the staging
  folder renamed to `jobs/<id>/outputs/`. A refused import keeps nothing and records an event.
- `admitRunnerTrainingAdapter {jobId, adapterId, name, approveAdmission: true}` copies the verified
  adapter into the Library with its real record (base model, dataset digest and counts, the exact
  hyperparameters, final losses, `source: "runner"`, runner identity and job ids) after re-hashing it.

## Train tab

Train → **Runner training jobs** card (shown when at least one runner environment exists): runner,
model, dataset, iterations, rank, learning rate; **Review upload** shows the identity, the file list
with sizes and digests and the upload digest; the user types or confirms the identity, ticks the
approval, sets the limits and the retention, then **Submit**. The job list shows state, progress,
limits, the last events and **Refresh**, **Cancel**, **Import outputs**, **Add to adapter Library**,
**Remove from runner**. Errors are shown as text.

## Acceptance

- `tests/runner-training-jobs-container.row1562.test.ts` (opt-in: `ORVLET_TEST_TRAINING_RUNNER_IMAGE`,
  Colima): a Linux container built from `tests/support/training-runner-image/Dockerfile` with its own
  sshd, reached on 127.0.0.1 with a pinned host key. Main's service reviews and uploads the real
  SmolLM-135M-Instruct (Apache-2.0) and the CC0 fixture dataset; the runner's MLX (CPU) trains; import
  verification, admission and a held-out loss comparison of the imported adapter on this Mac; a
  tampered output and a rewritten manifest refused; wall-clock and CPU limits; cancel; restart
  following without a second job; an interrupted send not resent; a runner reboot reported `lost`;
  delete-after-import.
- `tests/runner-training-jobs-row-1562.test.ts`: schemas, digest rule, progress parsing and the
  supervisor script's own behaviour (local processes, no SSH).
- A real Electron run of the card against the container is recorded in the row receipt.

A container on this Mac stands in for the user's machine: it proves Orvlet's SSH, upload, budget,
cancel, recovery and import behaviour against a separate OS, user and filesystem, not a remote
network or a GPU runner.
