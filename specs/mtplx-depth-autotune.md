# MTPLX depth auto-tune (`mtplx tune`, ledger row 505)

A work-in-progress simulation of this feature was removed on 2026-09-29 because it returned invented
results; no file, service or dialog from that simulation exists. The feature is the Orvlet Engine's
measured MTP depth sweep, specified in
[the depth tuning specification](orvlet-engine-mtp-depth-autotuning-v153-row-1115.md). This page
records how that workflow meets the MTPLX comparator's `mtplx tune` behavior.

## Requirement

On this Mac, for the loaded model, run ordinary decoding and each depth its own MTP head supports on
the same prompts, report each candidate's measured latency and whether its output matched ordinary
decoding, and keep the fastest correct choice for this Mac and these model files.

## How Orvlet meets it

- **Measurement:** Settings → Local models → Orvlet Engine → **Tune MTP depth** runs the Engine's
  sweep on the loaded model: an MLX target with its MTP sidecar, or a GGUF loaded with its `nextn` MTP
  layers. Each trial uses one bounded synthetic prompt for every candidate (ordinary decoding and depths
  1–3 that the loaded head supports), with an unmeasured warm-up and fresh caches. The result dialog
  shows each candidate's median output tokens per second, every run's tokens, rate and duration, and
  whether its output matched ordinary decoding.
- **Choice:** the recommendation is the fastest candidate whose output matched ordinary decoding on
  every run; ties prefer ordinary decoding, then the shallower depth.
- **Persistence:** **Apply on next load** saves `mtpDepth` and its binding (`mtpTuning`: device
  fingerprint, model content identity, measured time) into that model's preset through the settings
  owner's atomic update. Presets are user settings, so the choice survives an app or Engine restart.
- **Invalidation:** when the preset is loaded on a different Mac (chip or memory size) or after the
  model's files changed, the Engine ignores the tuned depth, loads with ordinary decoding and reports
  the stale binding; tuning again replaces it.
- **Unsupported models:** a model without an active MTP head cannot be tuned (the Engine says so and
  nothing is saved), and a GGUF preset with `mtpDepth` on a model without MTP layers loads with ordinary
  decoding and reports why.
- **Thermal limits:** the app never changes fan, power or cooling policy and makes no claim that
  thermal conditions were controlled; the receipt names the chip, memory and OS so results can be
  interpreted, and the user can rerun the sweep.

## Boundaries

No model is downloaded, no prompt or generated text is stored (the receipt keeps counts, rates,
durations and booleans), and no network request is made. Unit tests and a successful settings write
do not establish that MTP ran or that a depth is faster; receipts from real Engine runs do.
