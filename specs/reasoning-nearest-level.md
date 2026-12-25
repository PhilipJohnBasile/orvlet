# Nearest supported reasoning level (ledger row 2556)

When the model's option spec lists only some reasoning levels, a requested level outside the list is
not rejected. `nearestReasoningLevel` (adapters `model/nearest-reasoning-level.ts`) picks the closest one.

- Order (low to high): none/off/disabled, minimal, low, medium, high, xhigh, max. Names on one rung share a rank.
- Exact match wins. Otherwise the smallest rank distance; a tie goes to the lower level.
- A requested level, or supported levels, with no known rank are not guessed: an unrankable request is refused as before.
- Applied in `Model.prepareRequest` and when a model is created with default options.
- The request record (`requestControlsReport.reasoningLevelRequested`) names the requested level when it
  differs; `reasoningLevel` is the level sent. The request inspector shows
  "Reasoning level X (nearest supported to Y, which this model does not accept)".

## Real-app result (2026-11-02)
In the desktop app a model that accepts only low and medium was sent "Reasoning level medium" with
`reasoning_effort = medium` in the request body, and the inspector named it. The app chooses a
supported level itself before the request is built, so the adapter rule is not reachable from the
desktop UI; it is proven by `nearest-reasoning-level.row2556.test.ts` and applies to clients that
send an unsupported level (API, scripts, restored settings).

Executed: `tests/fixtures/nearest-reasoning-level-real-app.row2556.mjs` (passed, 229 s) on build
438962df; `pnpm exec tsx --test .../nearest-reasoning-level.row2556.test.ts` (5 pass).
Not run: a desktop path that requests an unsupported level, because the UI does not offer one.
