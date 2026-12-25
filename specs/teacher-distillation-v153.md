# Teacher-to-student distillation (rows 1552, 1553, 1554)

Status: feature contract, 2026-10-17. Supplements `specs/train-and-export.md` and
`specs/training-and-creation-capabilities.md` ("Training, transformation and evaluation"). It adds
three local MLX distillation objectives to Train. Row 1554 also accepts an external teacher route
(below, re-scoped 2026-10-18): a teacher server the user runs themselves, on this Mac's loopback or on
their own SSH runner. No provider ships and no account is involved; the student is always a Model
library model trained on this Mac.

## Shared rules

- **Selection.** The user selects the teacher and the student explicitly from the Model library
  (MLX or safetensors chat models). Nothing is chosen or substituted for them. The student must be
  trainable by the add-on's `mlx-lm` (LoRA); the teacher is only run forward or generates.
- **Ownership.** Main's `TrainingSupervisor` owns every distillation job (job kind `distill`), the
  one-job-at-a-time slot, the power policy and stop. The worker (`orvlet_distillation_v153.py`, via
  `orvlet_train.py distill` and `distill-generate`) trains and measures; Main validates the report
  against `distillationReportSchema`, re-hashes every artifact it names and writes
  `attestation.json`. A report Main has not attested is never shown as attested.
- **Identity and alignment.** Teacher and student each record a revision (SHA-256 over
  `config.json` and the weight files, as in exact resume), a tokenizer fingerprint (SHA-256 over the
  tokenizer files), the vocabulary size and the model card's declared license. The only alignment
  the local worker implements is `identical`: same tokenizer fingerprint, same vocabulary size and,
  checked after loading, the same logit width. Anything else is refused before training
  (`tokenizer_mismatch`, `vocabulary_mismatch`, `logit_width_mismatch`, `alignment_unsupported`).
  The pure contract's `explicit-map` alignment (row 1553 objective contract) is not executed by the
  worker.
- **Reuse terms.** The teacher's model card must declare a license whose outputs may train another
  model (Apache-2.0, MIT, BSD-2/3-Clause, CC0-1.0, CC-BY-4.0). Otherwise `teacher_reuse_not_admitted`.
- **Data.** Completions JSONL (`prompt`, `completion`) for training and a separate held-out file
  with reference completions. A held-out prompt that equals a training prompt after whitespace and
  case normalisation rejects the run (`train_eval_leakage`). Both files are copied into the
  experiment and hashed.
- **Formatting and mask.** The prompt is one user turn with the chat template's generation prompt
  (thinking disabled when the template supports it); the completion is followed by the end token.
  Only positions that predict completion tokens or the end token are masked in; prompt and padding
  are excluded.
- **Training.** LoRA on the student (`rank`, `scale`, `numLayers`), Adam, fixed iterations and batch
  size, seeded batch order. Teacher forward passes use `stop_gradient`; no teacher weight changes.
- **Export and reload.** The adapter is saved (`adapter/`), loaded from disk into a fresh copy of the
  original student and measured; then it is fused into a standalone model folder (`fused/`), which
  is loaded from disk and measured again. A reload check compares the trained in-memory model with
  the reloaded adapter on the first held-out items (teacher KL gap and greedy output equality).
- **Held-out comparison.** The original student, the teacher, the reloaded adapter and the reloaded
  fused export are measured on the same held-out items: `teacherKL` (full-vocabulary
  KL(teacher ‖ model) at temperature 1 on the reference completions), `referenceNLL`, `exactMatch`
  (greedy output equals the reference) and `lenientMatch` (the reference is the output's last number
  or word). Deltas against the original student and regression counts (`lostCorrect`,
  `newlyCorrect`) are reported. Absent measurements are `null`, never zero.
- **Costs.** `teacherCost` records teacher forward tokens and seconds, student rollout tokens and
  seconds, and (for row 1552) the curriculum generation cost, in `local-compute` units. No money is
  charged by the local route.
- **Stop.** Stop is honoured between updates. A stopped run is reported as `stopped`, admits no
  adapter and discards in-flight teacher scores.

## Row 1553: logit and probability distillation (`startDistillation`, objective `logit`)

`payload: "full"` trains on the teacher's complete distribution and is labelled
`full-vocabulary-kl`. `payload: "topk"` extracts the teacher's `topK` most likely tokens
`(topk_ids, topk_probs)` at each masked position together with the exact FP32 residual tail
probability mass `r = sum_{j not in topK} p_j` (computed over the non-top-K complement without
`1 - sum(topk_probs)` catastrophic cancellation when full teacher logits are scored, or
`max(0.0, 1.0 - sum(topk_probs))` when consuming pre-extracted probabilities). Training evaluates
the **exact `(K+1)`-bucket tail-mass sparse forward KL**:

`FKL_exact_tail = sum_{k in topK} p_k * (log p_k - log q_k) + r * (log r - log q_tail)`

where `log q_tail` is computed stably in FP32/FP64 log space as
`log1mexp(logsumexp(log_q_topK))` with an explicit floor `eps` so `r == 0` and
`sum_{k in topK} q_k -> 1` never underflow or emit `NaN`/`Inf` in values or gradients.
Pre-caching `(topk_ids, topk_probs, tail_mass)` decouples teacher memory from student updates in
both `orvlet_distillation_v153.py` and `orvlet_kl_recovery_worker.py` (`topK` recovery option).
Legacy sparse caches that omit `tail_mass` (or explicit `tail_bucket=False`) fall back to
renormalising teacher and student over `topK` (`top-k-approximate-kl` compatibility path).
Loss: `T² · KL(teacher_T ‖ student_T)` averaged over masked positions, optionally mixed with
hard-label cross-entropy (`hardLabelWeight`, 0 by default). Sequence-only supervision is row 1552's
objective and is never reported as KL.

### Sparse distillation preflight, memory policy, and polarity guardrails

- **Sparse cache preflight (`validate_sparse_teacher_cache`)**: validates consistent distillation
  temperature across cache and objective, matching `(topk_ids, topk_probs)` support shapes,
  in-range unique token ids, non-negative finite probabilities, and probability-sum conservation
  (`|sum(topk_probs) + tail_mass - 1| <= prob_sum_tol` when `tail_mass` is present; explicit
  legacy compatibility when `tail_mass` is omitted and `allow_legacy_without_tail=True`). Reports
  separate residual tail-mass coverage percentiles (`count`, `mean`, `p50`, `p95`, `max`) for code
  tokens and EOS/stop tokens and optionally fails closed when either exceeds configured p95 bounds.
- **Bounded teacher allocator policy (`TeacherMemoryPolicy`)**: configurable cache-limit
  (`cacheLimitBytes`, default 4 GiB), wired-memory limit (`wiredLimitBytes`, default 64 GiB), and
  periodic cache-clear + `gc.collect()` cadence (`clearEvery`, default 32) applied and restored
  around variable-length teacher scoring to prevent unbounded Metal allocator growth.
- **Post-collation gradient & polarity guard (`build_collated_token_weights`,
  `collated_objective_value_and_logit_grad`, `verify_collated_objective_polarity`)**: pure-CPU
  verifier confirming that ignored positions receive exact zero logit gradient, raising any
  supervised target logit strictly lowers loss, and the first token of a negative suffix-echo
  continuation never receives a positive EOS role weight (failure mode `#46`).

## Row 1552: reviewed sequence distillation

1. `generateDistillationCurriculum`: the selected teacher answers each prompt of a prompts JSONL
   with recorded generation terms (temperature, maximum new tokens, seed). The curriculum records
   the teacher revision, tokenizer and license, the prompts file hash, every item (prompt, answer,
   tokens, whether generation finished) and the generation cost. Main stores it under
   `{dataRoot}/training/distillation/curricula/<id>/` with every item `pending`.
2. `reviewDistillationCurriculum`: the user accepts or rejects items in Train → Distillation. Each
   review names the curriculum digest; a review of a different digest is refused.
3. `startSequenceDistillation` refuses while any item is pending or when nothing is accepted; it
   writes only accepted items as training data, binds the curriculum digest, review digest and
   accepted/rejected counts into the report and trains with objective `sequence`
   (`sequence-cross-entropy`). Held-out data must not share prompts with the curriculum.

## Row 1554: on-policy distillation (`startDistillation`, objective `on-policy`)

Each update samples `rolloutsPerStep` completions from the current student (temperature, maximum
new tokens, per-rollout seed). Each sampled token sequence is submitted to a `TeacherScoreQueue`:
at most `maxInFlight` outstanding requests, a token budget charged once at submission
(`teacherTokenBudget`; no retries, so nothing is charged twice), and a deadline
(`scoreDeadlineSeconds`). A response is admitted only if it names the expected teacher revision,
the SHA-256 of the exact submitted token sequence, one score per scored position, and arrives
before its deadline while the queue is not cancelled; otherwise it is counted as `stale`,
`mismatched`, `incomplete`, `timedOut` or `cancelled` and never reaches the optimizer. The student
then minimises the row 1553 KL on its own sampled positions (`on-policy-full-vocabulary-kl` or
`on-policy-top-k-approximate-kl`). A budget exhausted before the planned iterations ends training
with `stopReason: "teacherBudget"`. The local teacher scores in the worker process, one request at a
time on one GPU stream; `maxInFlight` bounds outstanding work. A response the scorer could not obtain
at all (a transport or HTTP failure) is counted as `failed` and never reaches the optimizer.

## External teacher routes (row 1554, re-scoped 2026-10-18)

The original criterion's "external teacher route" assumed a hosted provider account. It is re-scoped
to a teacher **the user runs**: any server that speaks the OpenAI `/v1/completions` contract with
token-id prompts and id-bearing `logprobs.content[].top_logprobs` (for example `llama-server --alias
<name>` from llama.cpp), reached in one of two ways chosen explicitly on the Train card ("Teacher
source"):

- `endpoint`: a URL, `https://` or `http://` on this Mac's loopback only, without credentials, query
  or fragment. Requests never follow redirects and never use a proxy.
- `runner`: a server on the runner's own `127.0.0.1:<port>`, reached through **one SSH connection** to a
  runner environment the user configured (`specs/runner-training-jobs-row-1562.md`, host key pinned,
  identity checked against the one the user selected). Main sends Orvlet's stdio relay
  (`orvlet_teacher_relay.py`, standard library only) to `<folder>/.orvlet/teacher-relay/`, verifies its
  SHA-256 there, and the worker starts `ssh … <runner python> <relay> --port N`. The relay forwards JSON
  lines to `http://127.0.0.1:N` for `/v1/completions`, `/v1/models`, `/props` and `/health` only. No
  port forwarding is used (the shared SSH options clear all forwardings). The relay ends with the run.

Request: `startDistillation` with `teacherRoute` instead of `teacherModel` (exactly one of the two),
objective `on-policy` with payload `topk` and `k ≤ 20` (the contract's limit), the teacher's declared
`model` name, `revisionSHA256` (SHA-256 of the teacher's weights file) and its reuse license (the same
admitted list as Library teachers). Before a job exists Main verifies the revision: for `endpoint` when
a local `weightsPath` is given (the file a cache link names is hashed), for `runner` always (the runner
hashes `weightsPath` itself). A different digest refuses the start ("not the declared revision").

Scoring (`orvlet_teacher_endpoint.py`): for each completion position the client sends the exact student
prefix as token ids (`max_tokens: 1`, `logprobs: k`, `temperature: 0`) and receives the teacher's top-k
next-token log-probabilities; the server's prompt cache makes each request one new token. Requests
for different rollouts run concurrently up to `maxInFlight`. An answer is admitted by the existing
`TeacherScoreQueue` only when it is:

- revision-bound: it reports the declared `model` name and the `system_fingerprint` pinned by the probe
  (otherwise `stale`);
- sequence-bound: `usage.prompt_tokens` equals the prefix length sent (otherwise the sequence digest is
  unconfirmed: `mismatched`);
- vocabulary-bound: every returned token id carries the same bytes as the student's token with that id
  (the server may render the student's added control tokens as empty text, accepted only for those
  ids); otherwise `mismatched`.

Before training a **probe** scores the last positions of the first training example: a different model
name (`teacher_endpoint_mismatch`), a server that does not count exact token prompts
(`alignment_unsupported`) or different token bytes (`tokenizer_mismatch`) reject the run before any
update. The held-out references are scored once by the endpoint (any unbound answer rejects the run).
The KD loss is the row 1553 top-k loss on the teacher's returned k tokens (`on-policy-top-k-approximate-kl`);
`teacherKL` in the evaluation is measured against the endpoint's top-k distribution renormalised, and
the report says so in `notEstablished`. The report records `alignment: "probe-verified"`,
`teacher.tokenizerSHA256: "none"`, `teacherRoute` (kind, label, model, pinned fingerprint, probe size,
request count, transport errors with up to three samples) and `teacherCost.currency:
"user-owned-compute"`. Attestation accepts `probe-verified` only with those fields.

Not established by this route: that the server's weights cannot change between answers under the same
model name and fingerprint (llama.cpp's fingerprint is its build, not the weights); the declared revision
is checked against the weights file before the run, and the per-answer binding is the reported model name
and fingerprint.

## Verification

- `pnpm exec tsx --test tests/teacher-distillation-v153.test.ts` (contract, attestation, review and
  the supervisor with the real worker; the real-model tests run only when
  `ORVLET_DISTILL_TEST_PYTHON` and the local Qwen3 models are present).
- `python -m pytest packages/desktop/native/train-worker/tests/test_distillation_v153.py`
  (model-free loss, mask, alignment, reuse, leakage and score-queue tests).
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainDistillationV153.test.tsx`.

Executed 2026-10-17 with Qwen3-1.7B-4bit (teacher) and Qwen3-0.6B-bf16 (student) on this Mac; numbers
and what was not run are in `docs/parity-workstreams/receipts/ledger-close-20261017/row1552.md`,
`row1553.md` and `row1554.md`.

External teacher routes: `tests/teacher-endpoint-distillation.row1554.test.ts` (contract tests always;
real runs with `ORVLET_DISTILL_TEST_PYTHON`, `ORVLET_TEST_TEACHER_GGUF` for a loopback `llama-server`,
and `ORVLET_TEST_RUNNER_TEACHER_GGUF` with `ORVLET_TEST_TRAINING_RUNNER_IMAGE` for a teacher served
inside the runner container); a fault-injecting loopback proxy proves stale and unconfirmed answers
from a real teacher are counted and excluded. Receipt:
`docs/parity-workstreams/receipts/ledger-close-20261017/row1554-endpoint.md`.

### Pre-launch completions validation (parity pass 4B)

- Before admitting `startDistillation` (both `trainPath` and `heldOutPath`) or
  `startSequenceDistillation` (`heldOutPath`), Main validates each completions file independently
  against the `completions` JSONL contract (non-empty `prompt` and `completion` strings on every row).
