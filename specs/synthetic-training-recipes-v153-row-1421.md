# Saved synthetic training-data recipes

## Goal and boundary

Train → Synthetic data lets a user save a prompt template, difficulty, sampling limits and a
mapping into Orvlet's existing SFT input formats. The user supplies the seed text, chooses one
specific Orvlet Engine chat model, asks for a bounded batch, inspects every sample with its
provenance, marks samples accepted or rejected, and hands only accepted samples into the existing
training dataset form.

This is a local data-authoring feature. It does not fetch source material, execute templates, run
tools, create tasks, choose a default/provider model, or call a remote inference endpoint. It does not
replace dataset assembly, preference-pair curation, training, or quality evaluation.

## Ownership and flow

- Main's existing `TrainingSupervisor` owns recipe files, generation runs, sample review state and
  exported JSONL. Persist beneath `{dataRoot}/training/synthetic-recipes/v1/`; directories use
  `0700`, files use `0600`, writes use private staging plus atomic rename, and reads/writes are
  asynchronous. Nothing in a recipe starts until the user presses Generate.
- The Train UI keeps only the current form and a projection of Main's validated recipe/run results.
  It uses the existing `trainAndExport` `IPlatformService` call; it does not read or write files.
- Main sends generation only to the Orvlet Engine's loopback endpoint using its current
  process-scoped token. Each request names the selected local Engine model explicitly. The Engine
  must confirm that exact model in its chat-model listing and its response must name the same model;
  no preferred, last-used or provider model is a fallback. The Engine may load the named local model
  as part of this explicitly requested generation. No provider catalog, credential or external
  endpoint participates.
- A run is sequential and one-at-a-time. The request admits 1–10 samples and 1–1024 output tokens
  per sample. Each accepted model response is persisted before the next request. An error or cancel
  keeps earlier samples and marks the run partial; it does not retry or report missing samples as
  generated. Training and generation cannot overlap in the TrainingSupervisor.
- The persisted recipe snapshot digest, exact recipe ID, user seed, rendered prompt, selected model
  ID, requested sampling limits, per-sample timestamp and response digest are visible in review and
  saved with each sample. Generated content is data only and is never executed.
- Review is per sample (`pending`, `accepted` or `rejected`). The export action requires at least one
  accepted sample, revalidates the recipe/run snapshot and writes JSONL in the selected recipe's
  saved `text`, `chat` or `completions` mapping. A sidecar binds the JSONL hash to each accepted
  sample's provenance. Main returns the exact JSONL path and digest; the UI selects and validates
  that path in the existing New fine-tune form. Training still requires the user's separate model,
  method and Start choice and uses its existing dataset and job admission.
- Generated samples and exports are retained with the user's training data. This feature adds no
  implicit cleanup, migration, remote synchronization or data deletion.

## Recipe fields and rendering

A recipe stores a stable generated ID, title, system prompt, user prompt template, difficulty
(`easy`, `medium` or `hard`), target format and target mapping, temperature, output-token cap and
creation/update timestamps. The prompt template accepts only `{{seed}}`, `{{difficulty}}` and
`{{sampleIndex}}`; values are inserted literally in one pass. Unknown placeholders, empty prompt
content, unsafe control characters (NUL, DEL and non-whitespace C0 controls), oversized strings,
invalid sampling bounds and unknown fields are rejected by shared runtime schemas. Tabs and line
breaks remain available for ordinary multi-line seed text. No expression, file, URL, tool or script
execution is supported.

Mapping behavior is explicit and lossless for Orvlet's existing SFT input shapes:

- `text`: map the model response to the `text` field.
- `chat`: map the rendered prompt to a user message and the model response to an assistant message.
- `completions`: map the rendered prompt to `prompt` and the model response to `completion`.

The prompt and completion are stored exactly as reviewed. A model response is bounded before it is
persisted or exported. Malformed Engine responses and a selected-model mismatch fail closed.

## Event order and stale work

1. Save validates the complete recipe and persists it under Main's training-data owner.
2. Generate receives a fresh request ID, exact saved recipe ID and digest, explicit Engine model ID,
   seed text, sample count and token limit. Main re-reads the recipe and refuses a stale digest.
3. Main starts one local Engine request at a time. Cancellation is scoped to the originating
   renderer/request ID. A late response after cancellation or sender disposal is not appended.
4. Main persists each accepted response with recipe snapshot and provenance before starting the next
   sample. If the operation fails, the run stays reviewable as partial.
5. Review transitions a sample only within its persisted run. Export reads the persisted accepted
   set, verifies the bound recipe and sample digests, writes JSONL plus a provenance sidecar using
   separate private atomic file writes, verifies both and returns their paths/digests. An incomplete
   export is removed before an error is returned.
6. The UI selects the exported JSONL through the existing dataset validation operation. A later
   user click on Start fine-tune remains the only training admission.

Run IDs, recipe IDs and sample IDs are runtime-validated opaque identifiers, not filesystem paths.
Writes serialize within the TrainingSupervisor. No response is broadcast to another window or
workspace; the existing Main-owned training IPC request returns only to its caller.

## Verified admission (row 1548)

A recipe may declare one built-in domain verifier (`verifier: { id, requireConstrainedDecode }`).
Without one, the behavior above is unchanged. With one, review acceptance is necessary but not
sufficient: only an accepted sample whose **latest** verification record `passed` for its exact
response digest is admitted to the exported JSONL. Failed and unjudged samples are never exported as
training data, and they are never removed from the run.

- **Approved verifiers only.** The catalog is fixed in source and has two kinds. The syntax
  verifiers `python-syntax` (the local `python3` compiles the text with `compile()` under
  `-I -S -B`) and `javascript-syntax` (the local `node` compiles the text with `vm.Script`) compile
  the text and never execute it. The execute verifiers `python-execute` and `javascript-execute`
  run the sample itself (see "Execution verifiers"). There is no user-supplied command, shell,
  argument or interpreter path, and nothing is downloaded or installed.
- **Explicit start.** Verification runs only when the user presses Run verifier on a finished run.
  It shares the store's one-active-run exclusion with generation.
- **Bounded process.** Main resolves the toolchain from absolute `PATH` entries only and refuses
  Apple's `/usr/bin/python3` installer stub unless developer tools are present (so no install prompt
  can appear). Each harness runs without a shell in its own process group, in a private empty
  temporary directory with a minimal environment (`PATH=/usr/bin:/bin`, `HOME`/`TMPDIR` set to that
  directory), sample text on stdin, a 10 s time bound and a 64 KiB output bound; the whole group is
  killed on timeout, overflow or cancellation (the caller's IPC signal).
- **Controls.** Before judging samples, the same toolchain runs a known-good and a known-bad control.
  Unless the good control passes and the bad control fails, every sample is `unjudged:
  controls-failed`; this is the no-op audit (a verifier that passes everything judges nothing).
- **Outcomes.** `passed` and `failed` come only from a well-formed harness result
  (`{"orvletVerifier":1,"ok":…,"version":…}`, exactly one line, exit 0) for syntax verifiers, or from
  the sample's own exit status for execute verifiers. Everything else is
  `unjudged` with a reason: `toolchain-missing`, `timeout`, `malformed-output` (bad JSON, wrong
  protocol, non-zero exit or signal, output overflow), `controls-failed`, `constrained-decode-absent`
  (the recipe requires constrained decoding and the sample was generated without it; the current
  Engine generator never applies it, so such samples stay unjudged), and `ambiguous-sample` (more
  than one fenced code block; one block is verified on its own, no block means the whole response),
  `sandbox-unavailable` (execute verifiers only: no OS sandbox, or the confinement probe was not
  denied, so no generated code ran) and `cancelled` (see "Cancellation").
- **Provenance.** Each record binds verifier ID, harness version and SHA-256, response digest,
  toolchain command, resolved and real path, binary SHA-256, the version the harness process reported,
  both control outcomes, a bounded diagnostic (2,000 characters, control characters replaced),
  duration and time. Records append (at most 8 per sample; a full history refuses further runs rather
  than dropping records) and are persisted after each sample.
- **Export.** The manifest's sample entries carry their admitting verification record, and
  `excluded` counts accepted samples kept out as failed or unjudged. Export refuses when no accepted
  sample passed. `verifyExport` (used again by Start fine-tune) recomputes the admitted set, so a
  later verification record, review change or tampered record invalidates an earlier export.

Every export that declares a verifier carries `verificationScope` in its manifest:
`{ verifierId, establishes, repairClaim, repairBrokenSHA256? }` where `establishes` is
`"parses-in-declared-toolchain"` for syntax verifiers and `"runs-to-completion-in-sandbox"` for
execute verifiers. The field is
covered by the manifest digest and `verifyExport` rejects a scope that does not match the recipe's
verifier. Exports without a verifier omit it and are unchanged. `repairClaim` is `false` for every
export except one from a repair recipe whose proof obligations held (see "Repair examples"); then it
is `true` and `repairBrokenSHA256` names the broken input. `verifyExport` rejects any other scope.

Syntax compilation establishes that a sample parses in that exact toolchain. Execution establishes
only that the sample ran to exit status 0 inside the sandbox within the time bound. Neither
establishes that the code is correct, safe, or good training data; the user's review remains required.

### Execution verifiers (row 1548)

`python-execute` and `javascript-execute` actually run the generated program, and only through the
existing command-sandbox owner (`@orvlet/shared/command-sandbox-spawn`, the wrapper the agent's
Bash tool and recipe success checks use; `specs/command-sandbox.md`). Main never starts a sample
outside it.

- **Confinement.** Seatbelt on macOS, bubblewrap on Linux when `bwrap` is on `PATH`, mode
  `read-only`, network `off`, and a fresh private scratch folder per run as the only writable
  location (it replaces the temporary folders). Reads are not restricted, as everywhere in the
  command sandbox, so a sample can read files the user can read; it has no network and its
  output is bounded to 64 KiB, and only a bounded diagnostic of a failing sample is stored.
  Orvlet's private state is denied by the same profile. The process still runs in its own group
  with a 10 s time bound, minimal environment and stdin as the program source (`python3 -I -S -B -`,
  `node -`).
- **Never unconfined.** When no sandbox is available every sample is `unjudged: sandbox-unavailable`
  and no generated code runs.
- **Confinement probe.** Before controls, the same sandbox runs a program that tries to write
  outside its scratch folder. Only a clean `denied` result proceeds; if the write succeeds (a no-op
  sandbox) or the probe cannot complete, every sample is `unjudged: sandbox-unavailable`.
- **Controls.** The known-good control (exit 0) and known-bad control (an uncaught error) run in the
  sandbox as for syntax verifiers; a verifier that does not pass the good and fail the bad control
  is `controls-failed`.
- **Outcomes.** Exit status 0 is `passed`; a non-zero status or a signal not sent by Orvlet is
  `failed` with the stderr head and tail as the diagnostic; a timeout is `unjudged: timeout`; output
  overflow is `unjudged: malformed-output`; a sandbox that refuses to start is
  `unjudged: sandbox-unavailable`. A passed or failed record carries `execution`
  `{ enforcement, mode, network, confinementProbe: "write-denied", exitCode, signal }`.
- **Explicit start only.** The UI labels these verifiers as running the sample in a read-only,
  network-off sandbox; nothing runs until the user presses Run verifier on a finished run.

### Cancellation

The user cancels with Cancel verification (`cancelSyntheticVerification { requestId }`, scoped to
the window that started it like generation cancellation; `verifySyntheticSamples` carries the
`requestId`), or implicitly when the window or Orvlet closes. Starting a training job is refused
while a verification runs. On a user cancel Main returns the persisted run with a message rather
than an error. The process group is killed and the sample that was in
flight receives an `unjudged: cancelled` record with its verifier, harness digest, toolchain and
controls, persisted before the cancellation error returns. Samples not yet started get no record
and still show "not run". Records written earlier are kept. A cancel before the controls finish has
no sample in flight and writes no record. A `cancelled` record is never admitted.

### Repair examples (row 1548)

A recipe may carry `repair: { brokenInput }` (1-4,096 characters). It is valid only with an executing
verifier (`python-execute`, `javascript-execute`), and its prompt template must contain
`{{broken}}`, which is replaced literally with the broken input (`{{broken}}` is rejected in
recipes without `repair`). The model's response is the repaired program, so every exported record
pairs the broken input (in the prompt) with its repair.

Proof obligations, evaluated by Main in one verification run, in one toolchain and sandbox, after
the confinement probe and the positive/negative controls:

1. The broken input is judged by the same execute verifier as the samples. Its result must be
   `failed`; `passed` or any `unjudged` reason (timeout, sandbox unavailable and so on) means no
   sample of the run can be a verified repair.
2. A sample's own record must be `passed` for its exact response digest.
3. Each sample record carries `repair: { brokenSHA256, broken: { outcome, reason?, exitCode,
   signal, diagnostic }, syntaxComparison: { verifierId, outcome, diagnostic? } }`. Admission to
   export requires `repair.brokenSHA256` equal to the digest of the recipe's current broken input and
   `repair.broken.outcome` equal to `failed`; otherwise the sample is counted as excluded and the
   export is refused when none qualifies.
4. The manifest scope then states `repairClaim: true` with `repairBrokenSHA256`. A repair claim never
   says the repair is correct or good data, only that the same execution verifier failed on the
   broken input and ran the repaired output to completion in the sandbox.

Validator comparison: in the same run the sibling syntax verifier (`python-syntax` or
`javascript-syntax`, with its own known-good and known-bad controls) is applied to the same broken
input and its outcome is stored in `syntaxComparison`. It never gates admission; it makes visible
that a syntax validator can accept input that execution rejects (a name error, for example), which
is what the comparison criterion asks to be recorded rather than asserted.

Recipes without `repair` are unchanged and keep `repairClaim: false`. Samples whose response digest
no longer matches, edited recipes (a new recipe digest) and tampered records are rejected by the
existing admission and `verifyExport` recomputation.

## Acceptance

Focused tests cover strict recipe bounds/placeholders, literal single-pass rendering, all three
training mappings, exact selected-model forwarding, model/response mismatch, bounded and sequential
generation, persistence of partial runs, request-scoped cancellation and stale-response rejection,
review transitions, provenance/hash-bound accepted export, tamper rejection and the actual UI flow
from Generate through Review to selecting/validating the accepted JSONL in New fine-tune.

These tests use a deterministic fake for Engine HTTP and the training IPC. They do not establish a
real Engine/model inference, macOS packaged UI, offline model availability or training quality gate.

Row 1548 acceptance runs the real executor against the installed `python3` and `node` with
positive/negative samples, and against wrapper toolchains that inject no-op, timeout, crash and
malformed output, plus an empty `PATH` for a missing compiler and a recipe that requires constrained
decoding (`tests/synthetic-training-verification-row-1548.test.ts`). See the row 1548 receipt for the
exact executed checks and limits.

Repair mode acceptance (same test file) runs real `python3` in the command sandbox: schema rules,
a repaired sample that passes after a broken input that fails (name error, accepted by
`python-syntax`), a still-broken sample that fails, a broken input that passes (no export, no claim)
and a broken input that times out (unjudged, no export).

### Real-app acceptance (2026-10-10)

`tests/fixtures/synthetic-training-recipes-real-app.row1421.mjs` drives the source desktop app on a
disposable home with the bundled Engine, a cloned `mlx-community/Qwen3-0.6B-4bit` and an existing
local mlx-lm Python. The flow is save recipe, explicit model choice, a real 5-sample run, per-sample
review and a 10-sample run cancelled after 1 sample. After a full restart, the recipe and review
state persist. Accepted-only export then goes to the New fine-tune form, and a real 4-iteration LoRA
job trains on exactly the accepted records.

Executed: the four focused test files above (18/18); the fixture (exit 0, 9/9
checks). Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1421/`.
Not run: the packaged app, `text`/`chat` mappings with a real model, an OS-level network block,
training quality.
