# Orvlet Engine MTP depth autotuning (row 1115)

## Scope

This is a local benchmark workflow for the Engine's model-native multi-token prediction (MTP)
feature. The MTPLX comparator note for row 1115 describes benchmarking ordinary decoding against
supported MTP depths 1–3, then saving the fastest depth. It does not describe tuning Metal
threadgroup dimensions. This specification covers the narrower behavior evidenced by the
comparator.

The tuner operates only on the currently loaded local target whose own MTP head is active: an MLX
target whose installed MTP sidecar is accepted by the Engine, or a GGUF target loaded with its
`nextn` MTP layers (`specs/orvlet-engine-mtp-speculation.md`, "GGUF target-native MTP"). It neither
downloads nor discovers an MTP head through a model catalog. Two-model draft speculation, unsupported
MTP depths, and generic low-level Metal kernel autotuning are outside this workflow. A loaded model
without an active MTP head (including a GGUF that fell back to ordinary decoding) is refused with an
actionable message and nothing is measured or saved.

## Workflow and ownership

- Settings → Local models → Orvlet Engine starts the sweep only after an explicit **Tune MTP depth**
  action. It uses the existing Local Host → Main → Engine control path.
- The Engine Model Host remains the sole owner of the loaded target, MTP head, per-depth configuration,
  and generation lifecycle. The tuner never maintains a second loaded-model cache or MTP state.
- The Host admits tuning as one cancellable, serialized operation after already-running work. A
  request cannot switch or unload the target between candidates. The tuner captures the loaded profile and MTP head once. It supplies a request-local depth override
  to the existing target verifier; the baseline uses ordinary decoding with prompt lookup and retained
  prompt caches disabled. It never unloads or changes the profile or adaptive depth during the sweep,
  so cancellation and failure leave the original model configuration intact. It does not skip the existing Host/Engine admission order.
- The Engine obtains the compatible candidate set from validated runtime capability. The sweep
  always measures ordinary decoding as the no-MTP baseline and adds only supported depths from
  1 through 3. A config field or requested depth alone does not establish support.
- Every candidate uses the same bounded prompt size, output limit, run count and deterministic
  sampling policy. Each candidate receives an unmeasured warm-up. Candidates use the same prompt within a trial,
  distinct prompts across trials, and newly allocated caches on every generation, so another
  candidate's cache cannot be counted as its work. The score is the
  median measured generation tokens per second. The receipt retains per-run timings, prompt/output token counts and actual MTP verifier counts,
  but never prompt or answer text. A purported MTP sample without proposed tokens and a target
  verification round fails the sweep.
- Every sample also records whether its output was byte-identical to the baseline's output for the
  same trial (`matchesBaseline`). The comparison uses an in-memory digest of each generated text; the
  receipt keeps only the boolean. A candidate is correct when all of its samples match. The baseline
  is the reference and is always correct.
- The Engine reports all measurements, their latency (`durationMs` per sample), their correctness and
  the fastest correct candidate. A depth whose output differed from ordinary decoding is reported and
  never recommended. Ties choose ordinary decoding, then the shallower MTP depth, which avoids
  selecting extra MTP work without a measured gain.
- The receipt names the measured device (`device`: chip and unified memory, the fingerprint used
  below) and the loaded model's content identity (`modelIdentity`, the SHA-256 the Engine computes
  over the model's files) and its format.
- The result dialog offers an explicit **Apply on next load** action. The existing settings owner
  saves the winner with a narrow exact-preset compare-and-set command inside its existing write
  queue and file lock. It reads the latest settings under that lock, compares the captured target
  preset, and derives the change from the latest preset list. Only its
  `mtpDepth` changes; all other preset fields and unrelated user data are preserved. The loaded
  profile stays unchanged. Stale Engine generations, loaded snapshots, or edited target presets
  cannot apply the receipt. A failed settings write is reported as failure and leaves the current
  loaded profile unchanged. Ordinary request-driven preset loading reads the saved value on restart.
- A failure or cancellation aborts the sweep, restores the profile that was active before tuning,
  and leaves presets unchanged. The result is a local receipt under the Engine's existing private
  benchmark directory.

## Per-device, per-model binding (row 505)

Applying a measured winner saves, in the same atomic preset update, `mtpTuning`: the receipt's
`device`, `modelIdentity`, the recommended depth (or `null` for ordinary decoding) and when it was
measured. `mtpDepth` and `mtpTuning` are written together; neither is written without the other by
Apply. On every request-driven load the Engine compares a preset's `mtpTuning` with the current device
fingerprint and the selected model's content identity:

- both match: the saved `mtpDepth` is used as an ordinary load setting (restart preserves it, because
  presets are user settings the Engine receives at start);
- the device differs (another Mac, or a different memory size) or the model's files changed: the tuned
  depth is not used. The model loads with ordinary decoding, and the loaded status reports
  `mtpTuningStale` (`device` or `model`) so Local models can ask the user to tune again;
- a preset with `mtpDepth` but no `mtpTuning` (set by hand) keeps its depth unchanged.

A stale binding never deletes or rewrites the preset; running the tuner again and applying replaces it.
The device fingerprint is the chip name and physical memory size; the operating system version is
recorded in the receipt but does not invalidate a choice.

## Hardware and thermal behavior

The app does not set fan speed, power mode, or system cooling policy. It makes no claim that fans
were pinned or that thermal conditions were controlled. The receipt identifies the local chip and
OS so results can be interpreted in context. The user can rerun the sweep under different ambient
or thermal conditions.

Instead of controlling conditions, the tuner records them and refuses to recommend a result measured
under conditions that distort it (row 1115):

- Immediately before and after every measured generation the tuner records `conditions`: the
  Engine power mode (`performance`, `balanced` or `quiet`), the decode duty cycle that mode
  resolved to, the macOS thermal state (0 nominal to 3 critical), Low Power Mode and the providing
  power source (`ac`, `battery` or `unknown`, from IOKit's public power-source API). These are
  read-only public APIs; no privilege, SMC access or prompt is involved.
- The receipt's `conditions` summary holds the first and last readings, the worst thermal state, the
  lowest duty cycle, whether Low Power Mode was seen, and the distinct power sources and modes.
  `recommendationWithheld` lists, sorted, `thermal-serious` or `thermal-critical` when any reading
  reached that state, `throttled` when the Engine's power policy slowed decoding (duty cycle below
  1), and `power-changed` when the power source, Engine power mode or Low Power Mode changed during
  the sweep. The shared receipt schema recomputes this summary from the samples and rejects a
  mismatch.
- A non-empty `recommendationWithheld` keeps all measurements visible, labels the fastest correct
  candidate "Fastest measured" instead of "Recommended", explains why, and disables Apply. The
  hook's Apply path refuses such a receipt as well, so no preset changes.
- The settings owner enforces this itself rather than trusting its caller. Every Apply command
  carries the Engine's receipt; the shared schema recomputes the winner and the conditions summary
  from the samples, and the command must name the receipt's model, alias and winning depth (and a
  binding whose device, model identity and `measuredAt` are the receipt's). A receipt without
  recorded conditions is refused; a non-empty `recommendationWithheld` returns the outcome
  `withheld` and writes nothing.
- `trialOrder` records, per trial, the candidate depths in measured order (0 is plain decoding). The
  candidate set and rotation are deterministic for a given supported-depth set and run count, so a
  sweep can be reproduced and compared. Prompts are not reproducible across sweeps: each sweep uses
  a fresh nonce so no candidate can reuse a cache from an earlier sweep.

## Verification boundary

Pure tests cover the candidate bounds, median score, deterministic tie-breaking, correctness-gated
winner selection, run aggregation, binding validation and error propagation. The GGUF model test and
the real-process test tune the cached Qwen3.5 4B MTP GGUF on this Mac: baseline and the exact depths 1–2 by default, plus depth 3 only with `includeInexactDepths: true` (`specs/orvlet-engine-mtp-speculation.md`, "Exact depths"), with
measured latency and correctness, then a restart with the applied preset, a changed device or model
binding, and a model without MTP layers. Engine tests must exercise the production caller against an installed local
MTP model and verify that the receipt's winner is applied to the existing preset and survives an
Engine restart. Unit tests and a successful settings write alone do not establish that the runtime
used MTP or that the measured winner is faster on a real Apple Silicon device.

## Production command and cancellation

The mounted Local models card reaches `tuneMTPDepth` through the public provider settings service,
private Host/Main bridge, and bounded Engine stdio protocol. A UUID identifies one explicit sweep;
the Host admits at most one tuning task and holds its existing exclusive turn gate until all sample
producers unwind. `cancelMTPDepth` cancels only that UUID, including a queued sweep. Old cleanup
cannot remove a replacement operation. Main rejects a response from an old process generation;
a timeout requests cancellation of the same UUID. Closing/unmounting the tuning control cancels
its pending sweep. Tuning never starts or downloads a model. Load options expose MTP depths 1–3;
unsupported depths are refused by the installed runtime, without reporting a plain-decoding fallback
as an MTP measurement. Preset persistence and live model performance remain separate acceptance
gates; no receipt alone proves a throughput improvement.

## Apply ownership and atomic preset update

The mounted hook captures the provider service and settings service as one control lifetime. A
replacement increments its epoch; cleanup cancels only that lifetime's sweep and pending Apply UUID.
Apply takes its UUID synchronously before React commits, so repeated clicks cannot admit duplicate
writes. Every awaited stage checks that UUID, the service epoch, the selected receipt and the current
Engine generation/model/alias/loaded timestamp before further effects or publishing a result. It
re-reads the Engine after the settings read to reject a reload during a deferred read. Cancellation
errors belong only to the captured sweep UUID and lifetime.

`ISettingService.applyOrvletEngineMtpWinner` validates a bounded UUID/model/alias/depth command plus
the captured runtime-validated target preset (or null when no target existed) and the measured
receipt it applies (see "Hardware and thermal behavior": a withheld or condition-less receipt is
never saved). Under the existing
queue and file lock it refuses a changed target or managed presets and changes only that target's
`mtpDepth` in the latest list. It preserves concurrent edits to other presets and all preserved
settings entries. There is no public arbitrary mutation callback or additional write lock. At most
32 pending winner commands can be registered in this same settings owner. A cancellation targets
only its registered UUID and makes the existing stale-write predicate false until the atomic rename
commit phase begins; once rename begins, cancellation returns false and cannot undo committed data.
The hook refreshes the existing settings projection and sends the latest persisted presets through
`IPlatformService.syncAppSettings` only while its operation and model are still current.

Mounted controls cover delayed Apply across provider/settings replacement, duplicate clicks before
React commits, a reload during a deferred settings read and stale cancellation errors. Settings
owner controls cover concurrent other-preset preservation, same-target conflict, managed policy,
command bounds and cancellation before rename. These controls do not run a native model.
