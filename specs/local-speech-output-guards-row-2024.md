# Local speech output guards (row 2024)

TensorFold's expressive speech output includes guards around a rendered take: a take that goes silent
is stopped, and a whole reply is rendered again when it ends in silence, is much shorter than its
text, or jumps pitch register. Its input may carry bracketed delivery controls (`[whispers]`,
`[laughs]`, …), and not every control is welcome in the user's voice. This row brings the same
guards to Orvlet's **local** speech routes (`kokoro`, `voiceProfile`, `designedVoice`) without
calling a model, a hosted service or a second renderer, and without changing what the selected local
model does with the words it receives.

## Scope and ownership

- `packages/services/src/local-speech/speechOutputGuard.ts` owns the pure mechanism: WAV decoding,
  frame RMS/silence measurement, duration expectation from text, autocorrelation pitch estimate,
  bracketed delivery-control parsing, and one deterministic accept / stop / redraw decision.
- `packages/services/src/local-speech/localSpeechService.ts` owns the loop: it applies the delivery
  allowlist, renders through the existing `orvlet speech say` path, measures each WAV, and either
  plays the accepted take, stops with a reason, or renders the whole reply again within the user's
  bounds. It never retries a failed CLI run.
- `packages/ui/src/settings/SpeechOutputGuardsRows.tsx` owns the settings controls. `Main` reads the
  same values from `AppSettings` in `localSpeechConfig`; the renderer never supplies thresholds with
  a speech request.
- No model weights, Python package, engine route or network connection is added. Analysis is local
  and happens after the CLI returns its 16-bit mono WAV.

## Settings

All settings are absent/off by default. An invalid stored value is dropped, never remapped.

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `speechOutputGuardsEnabled` | `false` | boolean | Turns the guard on for local speech routes. Off keeps today's single render. |
| `speechOutputSilenceDbfs` | `-40` | −90…−6 dBFS | Frame RMS at or below this is silence. |
| `speechOutputSilenceMs` | `1000` | 50…5000 ms | Trailing silence at least this long means the reply ended in silence. |
| `speechOutputShortReplyRatio` | `0.3` | 0.1…1 | Voiced time below `ratio × expected seconds` is a short reply. |
| `speechOutputPitchJumpSemitones` | `6` | 1…24 | A median-register difference at or above this many semitones is a register jump. |
| `speechOutputMaxRedraws` | `2` | 0…5 | Most whole-reply redraws after the first render. |
| `speechOutputRedrawBudgetMs` | `15000` | 500…60000 ms | Wall-clock budget for the first render and every redraw. |
| `speechOutputAllowedControls` | `[]` | up to 24 controls | Bracketed controls that may stay in the text sent to the local model. |

## Audio analysis (pure functions)

A WAV must be RIFF/WAVE, PCM (or extensible PCM), 16-bit, one or two channels. Samples are decoded
to mono float. Frames are 20 ms; a frame is voiced when its RMS is above the silence threshold plus
6 dB (a hysteresis band), so a take exactly at the threshold is silence.

Measured per take:

- `durationSeconds`: decoded sample count / sample rate.
- `rmsDbfs`: overall RMS in dBFS (`20 log10 rms`, floor −120 dBFS).
- `voicedSeconds`: voiced frame count × 20 ms.
- `trailingSilenceSeconds`: unbroken silent frames at the end.
- `longestSilenceSeconds`: the longest silent run anywhere (reported, not a decision).
- `medianPitchHz`; `startPitchHz` and `endPitchHz` from the first and last third of voiced pitch
  frames; 40 ms Hann-windowed frames, 20 ms hop, normalized autocorrelation over 70–500 Hz, voicing
  strength ≥ 0.45, parabolic interpolation.
- `pitchJumpSemitones`: the larger of `12 log2(end/start)` and `12 log2(median/reference)` when a
  reference pitch from the previous accepted take exists.

`expectedSpeechSeconds(text)` is deterministic: words / 2.6 per second, plus 0.22 s for each
sentence-ending mark and 0.12 s for each comma, floor 0.4 s. Bracketed controls are not words.

## Calibration decision (2026-11-04)

The launch defaults are pinned by measuring real Kokoro takes through the guard's own analysis, not
by the tone fixtures. Ten takes (three voices — `af_heart`, `af_bella`, `am_adam` — one-word to
two-clause replies) were rendered with the real `mlx-community--Kokoro-82M-bf16` model through the
built CLI and analyzed with `analyzeSpeechWav` at −40 dBFS; the same code reproduced the
2026-11-03 real-app sidecars exactly (kept take 001: 3.75 s, voiced 1.96 s, trailing 540 ms,
−26.4 dBFS), so the analysis has not drifted. Receipt:
`docs/parity-workstreams/receipts/row2024-20261104-l7/`.

Measured on clear takes (min / median / max over the ten):

| Quantity | Min | Median | Max | Old default | Pinned default |
| --- | --- | --- | --- | --- | --- |
| Trailing silence | 500 ms | 620 ms | 780 ms | 300 ms | **1000 ms** |
| Voiced / expected seconds | 0.398 | 0.468 | 0.601 | 0.5 | **0.3** |
| Within-take pitch jump | 0.16 st | 3.22 st | 5.01 st | 6 st | 6 st (unchanged) |
| Overall RMS | −27.3 dBFS | −26.4 dBFS | −22.1 dBFS | −40 dBFS | −40 dBFS (unchanged) |

Under the old defaults **0 of 10** clear takes were accepted: Kokoro pads every take with
500–780 ms of trailing silence (the longest silence in every take is the trailing one), so every
reply redrew `ended-in-silence` to the redraw bound (9.4 s wall clock for a 3.1 s render in the
2026-11-03 real-app run), and 7 of 10 takes also sat below the 0.5 short-reply ratio because
20 ms-frame voicing at −34 dBFS counts only part of natural speech. The pinned defaults sit
outside the measured clear-take envelope with headroom (1000 ms is 28% above the worst padding;
0.3 is 25% below the worst clear ratio, so a take missing roughly a third of its voiced time
still redraws), and all ten takes accept `clear` under them. The pitch default stays at
6 semitones: every clear take measured under it, but the margin over a falling declarative
(5.01 st) is thin and is recorded here rather than widened without evidence.

Decision-table consequences, checked against the same measurements: the `ended-in-silence` rule
now means "more than a second of trailing silence", i.e. padding beyond any observed model norm,
not the model's own end padding; precedence is unchanged, so with the ratio at its pinned default
a pitch-threshold calibration is no longer pre-empted by `short-reply` on a clear take (the
2026-11-03 pitch leg timed out for exactly that reason: reason `short-reply` at ratio 0.5 with a
3.25 st jump against a 1 st threshold).

Not covered by this calibration: the `voiceProfile` and `designedVoice` (Qwen3-TTS) routes — no
consented profile exists on this machine to measure, so their padding and voicing norms are
unmeasured; the settings remain the user's per-route calibration knobs. Kokoro's `speed` setting
(0.5–2) scales voiced time and `expectedSpeechSeconds` does not account for it; at speed 2 a clear
take's ratio roughly halves and can cross even the pinned 0.3. Both are pre-existing limits of the
heuristic, recorded in Limits below.

## Decisions

One decision per take, in this order:

| Decision | Reason | When |
| --- | --- | --- |
| stop | `silent-take` | fewer than 0.15 s voiced or overall RMS below the silence threshold |
| redraw | `ended-in-silence` | trailing silence ≥ `speechOutputSilenceMs` with voiced speech present |
| redraw | `short-reply` | voiced time < `speechOutputShortReplyRatio` × expected time |
| redraw | `pitch-register-jump` | `pitchJumpSemitones` ≥ the threshold |
| accept | `clear` | none of the above |

A **stop** returns no audio (`ok: false`, `code: "speech-guard-stopped"`) and names the reason.
A **redraw** renders the whole reply again with the same text and voice. The loop is bounded twice:
at most `speechOutputMaxRedraws` redraws, and no redraw starts once the wall-clock budget is spent.
When the last take still fails and a bound is reached, that take is accepted and its attempt report
carries `bound: "max-redraws"` or `bound: "time-budget"`; the user hears a take instead of a silent
loop. A cancelled render, a CLI failure or an aborted signal returns immediately and is never
retried.

The result carries `guard.attempts` (duration, voiced seconds, expected seconds, dBFS, trailing
silence, median pitch, semitone jump, decision, reason, bound) and `guard.droppedControls` /
`guard.allowedControls`, so every stop or redraw has a machine-readable reported reason. Main logs
the reasons and attempt count, never the reply text.

## Bracketed delivery controls

Input is scanned for `[control]` where the control is 1–32 characters of ASCII letters, digits,
spaces, `_` or `-` and starts with a letter. Such a token is a delivery control; other bracket
content (for example `[1]` or code) is ordinary text and is not changed.

- A control in `speechOutputAllowedControls` stays in the text sent to the model, normalized to
  lower case with single spaces, for example `[whispers]`.
- Every other control is removed from the text sent to the model and reported as a dropped control.
- Whitespace and spacing punctuation left by a removed control are tidied. If no words remain, the
  request fails with `speech-text-empty` before any process starts.
- Delivery controls are only filtered when the guards are enabled; with the feature off, the text
  reaches the model exactly as before.

## Acceptance

1. Real WAV fixtures made locally with ffmpeg (a 220 Hz speech-like tone, digital silence, a
   truncated take, a take ending in silence, and a 220→440 Hz octave jump) decode and measure to
   the documented durations, dBFS, trailing silence and pitch within tolerance.
2. The decision table maps those fixtures to accept / stop / redraw with the reasons above.
3. The service renders again only for a redraw, passes only allowlisted controls to `orvlet speech`,
   reports dropped controls, stops a silent take, and stops redrawing at the count and time bounds.
4. Settings → Voice exposes the toggle, thresholds, bounds and allowlist; a change is saved through
   the settings service and an invalid value is rejected by the stored-settings schema.
5. The existing single-render path is unchanged when the guards are off.

## Limits

- The guard measures the model's WAV after generation; it cannot stop the model mid-take. "Stop a
  take that goes silent" means the silent take is not played, not that the model is interrupted.
- Pitch is a median autocorrelation estimate, not a perceptual listener or a formant study. It is
  reliable for sustained voiced speech and deliberately refuses noise-like frames.
- `expectedSpeechSeconds` is a calibrated reading-rate heuristic, not a model-specific duration
  predictor. The ratio is the user's calibration knob. It does not account for Kokoro's `speed`
  setting: at speed 2 a clear take's voiced ratio roughly halves and can cross even the pinned
  0.3 default.
- The pinned defaults are calibrated on Kokoro takes only. The `voiceProfile` and
  `designedVoice` (Qwen3-TTS) routes share the guard code but their padding and voicing norms are
  unmeasured (no consented profile on the calibration machine).
- Redraws multiply the model load (each CLI run starts Python), so the default budget is 15 s and
  the default count is 2. A redraw that begins just inside the budget can finish after it.
- No local expressive TTS model in this build advertises a bracketed-control vocabulary; with an
  empty allowlist the controls are stripped and reported. The allowlist exists for a model the user
  brings that does understand such tokens.
- Real Electron/TTS acceptance (a live local model with the app's own speakers) was not run in
  the original lane; it has since run green end to end (see Executed, 2026-11-04).

## Verification

- `packages/services/test/speechOutputGuard.row2024.test.ts` (11 tests): delivery-control parsing,
  expected-duration arithmetic, decision order, and the service loop with a stub `orvlet speech`
  that copies real fixtures — redraw, silent stop, the count and time bounds, the cross-reply pitch
  reference, guards off, controls-only text and an undecodable WAV.
- `packages/services/test/speechOutputGuardWav.row2024.test.ts` (8 tests): the committed ffmpeg WAV
  fixtures and the manifest's recorded decisions.
- `packages/ui/test/speechOutputGuards.row2024.test.tsx` (4 tests): the Settings → Voice controls and the
  stored-settings ranges.
- `packages/shared/src/validationAppSettings.ts`: the stored-settings ranges, checked by typecheck
  and the settings DOM test (invalid values are refused in the form).

## Executed

2026-10-30, `~/git/orvlet-worktrees/s1`; receipt
`docs/parity-workstreams/receipts/s1-20261030/2024/README.md`.

| Command | Result |
| --- | --- |
| `pnpm exec tsx --test packages/services/test/speechOutputGuard.row2024.test.ts` | 11 passed |
| `pnpm exec tsx --test packages/services/test/speechOutputGuardWav.row2024.test.ts` | 8 passed |
| `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/speechOutputGuards.row2024.test.tsx` | 4 passed |
| `lane.sh build s1 -- timeout 1800 pnpm typecheck` | exit 0 |
| `lane.sh build s1 -- timeout 1800 pnpm lint` | exit 0, 0 warnings |
| `lane.sh build s1 -- timeout 1800 pnpm architecture:check` | exit 0, 0 new violations |
| `lane.sh build s1 -- timeout 1800 pnpm check:english` | exit 0 |

Measured fixture numbers (24 kHz mono s16le, ffmpeg 9.0.2): clear 2.000 s / −31.53 dBFS / 220.95 Hz
median / accept; silence 1.500 s / −120 dBFS / stop; short 0.700 s / 0.33× expected / redraw;
trailing silence 0.800 s after 0.800 s voiced / redraw; octave jump start 220.95 Hz → end 440.47 Hz
= 11.94 semitones / redraw. Full manifest: `packages/services/test/fixtures/speech-guard-row2024/
manifest.json`. (The short and ends-in-silence fixtures were regenerated on 2026-11-04 — 0.4 s
short, 2 s trailing — because the originals sat inside the measured clear-take envelope; the
manifest records the current files.)

2026-11-04, Orvlet checkout on `main`; receipt
`docs/parity-workstreams/receipts/row2024-20261104-l7/README.md`. Ten real Kokoro takes measured
through the current analysis (trailing padding 500–780 ms, voiced/expected 0.398–0.601, pitch
jumps 0.16–5.01 st; 0/10 accepted under the old defaults, 10/10 under the pinned ones), then the
real-app fixture run end to end.

| Command | Result |
| --- | --- |
| `pnpm exec tsx --test packages/services/test/speechOutputGuard.row2024.test.ts packages/services/test/speechOutputGuardWav.row2024.test.ts` | 19 passed |
| `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/speechOutputGuards.row2024.test.tsx` | 4 passed |
| `pnpm exec tsx --test packages/services/test/localSpeechService.row1271.test.ts packages/services/test/localSpeechDesignedVoices.row1636.test.ts` | 7 passed |
| `node --import tsx tests/fixtures/local-speech-output-guards.row2024.mjs` (real Kokoro, audible playback) | exit 0, 8/8 checks, `passed: true` |
| `pnpm typecheck` | exit 0 |
| `pnpm lint` | exit 0, 0 warnings |
| `pnpm architecture:check` | exit 0, 0 new violations |

The first reply accepted on attempt 1 in 2889 ms under the pinned defaults (the 2026-11-03 run
needed 3 attempts and 9444 ms for the same reply); the pitch-register, 500 ms time-budget and
delivery-allowlist legs all pass, and SenseVoice transcribed the kept controls WAV.

## Not run

- The `voiceProfile` / `designedVoice` (Qwen3-TTS) routes under the guards in the real app: no
  consented profile or saved designed voice exists on the calibration machine. The guard code
  path is route-shared; only their calibration norms are unmeasured.
- Kokoro at `speed` ≠ 1 under the guards (see Limits).
