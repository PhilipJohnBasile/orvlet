# Distributed gradient training orchestration (parity row 1563)

## Behavior

A distributed training job runs one gradient step on several ranks that each hold a disjoint shard of one
declared dataset and start from one declared model. Orvlet, not a numerical library, owns the job: the
declared topology, model and data identity, per-epoch leases, the synchronization barrier, resource limits
and coordinated checkpoints. A library distributed-init call alone is not orchestration and is not used.

The coordinator (`packages/desktop/src/main/training/distributedTrainingV153Row1563.ts`) validates a plan
(`packages/shared/src/train-and-export/distributedTrainingV153Row1563.ts`): `worldSize` and exactly that many
unique ranks with unique worker ids, a route per rank (`local` or `ssh` with a host), a model id and SHA-256
revision, a data id and SHA-256 revision, seed, steps, learning rate, checkpoint cadence and limits
(`leaseTtlMs`, `stepTimeoutMs`, `maxGradientBytes`, `maxRecoveries`, `maxSteps`).

## Protocol

Ranks are processes that speak validated JSON lines on stdio (local interpreter, or `ssh host -- python worker`).
Each cohort has an epoch; each rank gets a random lease token for that epoch. Every coordinator request carries
epoch and token; every rank event is schema validated and must echo them.

1. `init` then `ready`: the rank reports the model and data revisions it computed. Any difference from the plan,
   or any disagreement on initial parameters, fails the job as `revision_mismatch` before an update exists.
2. `checkpoint` step 0 is committed before training so every recovery has a restore point.
3. Per step: `compute` to all ranks, gradients (digest-checked, finite, size-limited) are collected at a
   barrier, reduced as a sample-count weighted mean in rank order with a float64 accumulator, then `apply` is
   sent to all ranks. A rank applies a step at most once; a repeat is acknowledged as `duplicate`. All
   acknowledged parameter digests must be equal.
4. Coordinated checkpoint: every rank writes its file atomically and reports parameter and file digests. The
   `manifest.json` and `latest.json` are written (tmp then rename) only when all digests are equal.
5. `final` returns parameters; ranks must agree.

## Failures

A rank that exits, answers `rejected`, sends invalid or non-finite data, misses its lease, or exceeds the step
deadline aborts the cohort. Unless a terminal condition holds, the coordinator fences the cohort (late
messages are journaled as `stale-message-rejected`, never reduced), starts a new epoch with new tokens and
restores every rank from the last committed checkpoint, verifying the restored digest. Terminal: revision
mismatch, `maxGradientBytes`, or `maxRecoveries` exhausted. `resume` continues from `latest.json` only when job
id, revisions and world size match. Cancellation stops all ranks and reports `cancelled`.

## Workloads

The plan declares one `workload`:

- `selfcheck` (default): the in-repo synthetic regression MLP (64 samples). It needs only `mlx` and `numpy`. It is the
  protocol's fast fixture and the Train tab's "Self-check" choice.
- `sft-lora`: a real local MLX model with LoRA adapters trained on a local JSONL file (`text`, `prompt`+`completion`
  or `messages` records). It runs in `orvlet_distributed_sft_row1563.py`, which is the same protocol as the self-check
  rank but a different backend. It reuses the SFT/LoRA worker's pieces rather than a second implementation:
  `orvlet_train.offline_environment` (Hugging Face offline mode), mlx-lm's `load`, `linear_to_lora_layers` with the
  same `rank`/`scale`/`num_layers` parameters as `orvlet_train.py`'s job hyperparameters, and mlx-lm's
  `default_loss` (token-normalized cross entropy). The coordinator owns the update, so the rank applies the reduced
  SGD step instead of running mlx-lm's Adam loop; optimizer state is therefore never rank-local.
  - Gradient unit: the flat float32 vector of the LoRA parameters in sorted-name order. `sampleCount` is the shard's
    target-token count, so the sample-count weighted mean equals the full-batch token-normalized gradient exactly.
  - Each step is a full-batch step over the rank's shard (a fixed order, no sampling), so the result is comparable with
    the single-rank reference (`--reference`), which runs the same recipe on the whole file.
  - Identity: `model.revision` is the SHA-256 over the model directory's `config.json` and every `*.safetensors`
    file (sorted by name, name and bytes); `data.revision` is the SHA-256 of the JSONL bytes. Each rank computes both from
    its own filesystem. An ssh rank therefore needs the same absolute model and dataset paths on its host, and a
    different copy is refused as `revision_mismatch` before any update.
  - LoRA initialization uses `mx.random.seed(plan.seed)`, so all ranks must report one initial parameter digest.

## Train tab and IPC wiring

`trainAndExport` accepts `runDistributedTraining`, `cancelDistributedTraining` and `listDistributedRuns` (validated in
`packages/shared/src/train-and-export/protocol.ts`). Main's TrainingSupervisor owns them:

- `runDistributedTraining` carries a `requestId`, a workload (`selfcheck`, or `sft-lora` with a Library model id and a
  dataset path), the rank routes (at least two; `local` or `ssh` with a host), steps, learning rate and optional limits.
  For `ssh` ranks it also carries absolute remote `python` and `workerScript` paths. Main resolves the Library model,
  hashes model and dataset to build the declared revisions, uses the chosen Python add-on interpreter for local ranks,
  refuses while any other training job, synthetic generation or distributed run is active, and runs the coordinator.
  The call returns when the run ends with `distributedRun`: status, reason, steps, recoveries, first and last loss,
  final parameter digest, checkpoint directory and the journal tail.
- `cancelDistributedTraining` aborts the run of the same window; the coordinator stops every rank and reports
  `cancelled`.
- `listDistributedRuns` returns the persisted summaries (`<data root>/training/distributed/<jobId>/summary.json`, written
  while the run progresses and when it ends); checkpoints live beside it. Nothing starts until the user presses
  Run on the Train tab, and nothing is sent to the network (the ssh route runs only the declared host and only when
  the user lists one).
- The Train tab shows a "Distributed run" card (only when the Python add-on is ready): workload, model, dataset,
  local rank count or host list, steps and learning rate, Run and Cancel, and the last runs with their journal.
  Errors are shown as text. The packaged train-worker resource includes both rank modules.

## Evidence limits

`tests/train-distributed-orchestration-row1563.test.ts` runs real MLX ranks as separate processes on one Mac and
compares reduced gradients and results with an independent single-rank full-batch reference, for the self-check
workload and for the `sft-lora` workload with a real licensed model (SmolLM-135M-Instruct, Apache-2.0).
`tests/train-distributed-ipc-row1563.test.ts` drives the supervisor request path. The `ssh` route is exercised
against a stub `ssh` executable that runs the remote command locally (it verifies the exact command line and the
stdio protocol through that path, not a network, authentication or a second machine). The launcher also accepts ssh
connection options (port, identity file, identities-only, known-hosts file and strict-host-key-checking mode;
`SshRankOptions` in `distributedRankLauncherV153Row1563.ts`), and
`ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/train-distributed-ssh-sshd-row1563.test.ts` runs one rank through the
real `/usr/bin/ssh` against a throwaway unprivileged sshd on 127.0.0.1 (`tests/support/unprivilegedSshd.ts`, its own
port, host key and client key; Remote Login and `~/.ssh` are untouched): the two-rank run matches the single-rank
reference, a revision mismatch over ssh is refused with zero updates, killing the ssh rank recovers from the
coordinated checkpoint, and a port with no sshd fails visibly. That proves Orvlet's ssh transport, authentication
plumbing and stdio protocol; the remote rank still executes on this Mac's MLX, so a true two-Mac run remains an
owner-only gate. Real Electron acceptance is described in the row receipt.
