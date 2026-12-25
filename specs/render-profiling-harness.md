# Render profiling harness (row 2254)

A developer command replays deterministic streamed-chat and layout scenarios against the real renderer
components and reports per-component renders and self time, long tasks and frame gaps, with medians
and run-to-run spread. It never launches Orvlet, reads no user data and uses no network.

## Product rule

- Command (from the repository root):
  `pnpm --filter @orvlet/ui perf:render -- [--runs N] [--scenario streamed-chat|long-transcript|layout-resize|all]`
  `[--target jsdom|chromium|electron] [--throttle RATE] [--out report.md] [--json report.json]`.
  Defaults: 7 runs, all scenarios, target jsdom, no throttle.
- Targets. `jsdom` runs in Node with no browser (layout is not computed, so frame gaps are event-loop
  gaps). `chromium` runs the same scenario code, bundled with esbuild, in a headless Chromium that
  Playwright already has locally (`--chromium-path` or `ORVLET_CHROMIUM_PATH` overrides discovery); it
  has real layout, `PerformanceObserver("longtask")` and `requestAnimationFrame` gaps. `--throttle R`
  (Chromium only, R >= 1) applies CDP `Emulation.setCPUThrottlingRate`; without a local Chromium the
  command says so and exits 2 instead of faking a result. jsdom with `--throttle` is refused.
- Fixtures are deterministic: a seeded generator (mulberry32, seed in the report) builds the same
  Markdown stream (headings, lists, tables, fenced code, inline math) and the same transcript rows
  every run. The streamed text arrives in fixed-size chunks, one React commit per chunk.
- Scenarios:
  - `streamed-chat`: the real `ConversationTimeline` and `MessageResponse` (Streamdown) render one
    assistant turn that grows chunk by chunk.
  - `long-transcript`: 120 completed turns plus one streaming turn (virtualized timeline).
  - `layout-resize`: the transcript viewport is resized through a fixed sequence of widths/heights while
    the stream continues.
- Metrics: per profiled region (Profiler ids `ConversationTimeline`, `TurnRow`, `MessageResponse`):
  commits ("renders"), total actual duration, and self time = actual duration minus the actual
  duration of the profiled regions directly nested inside it (React reports only subtree time, so
  self time is this derived figure; it is labelled that way). Long tasks: main-thread blocks over
  50 ms (Chromium: Long Tasks API; jsdom: per-commit synchronous time). Frame gaps: the largest and
  95th-percentile interval between animation frames minus 16.7 ms.
- Reporting: each metric is the median over runs with min..max and relative spread
  ((max-min)/median). The report prints the environment (Node, React, target, throttle, CPU model).
  One warm-up run is discarded. The harness exits 1 when a scenario's rendered text lacks the final
  fixture sentence (the replay did not complete).

## State ownership

The harness owns only its report output. Product components are stubbed only where they need task
services (navigator, rail, selection tooltip, tool recording), as the existing timeline tests do; the
stubs live in `packages/ui/perf/stubs.tsx` and are shared by both targets.

- `electron` target (row 2254): the same bundle replayed in a real, visible Electron BrowserWindow (GPU compositing,
  system fonts) from the checked-out `electron` dependency, on a throwaway user-data directory deleted afterwards;
  it never starts Orvlet. `--throttle R` applies the same CDP rate.

## Acceptance scenario

`pnpm --filter @orvlet/ui perf:render -- --runs 3 --scenario streamed-chat` prints a table with renders,
self time (median, min..max, spread), long tasks and frame gaps for the three regions and exits 0;
running it twice gives the same render counts. With a local Chromium,
`... --target chromium --throttle 4` prints the same table with larger times.

## Not proven here

Numbers from the packaged (asar) Orvlet app: the electron target uses the source Electron binary with a blank
page, not the Orvlet shell; task-service surfaces stay stubbed; frame gaps in jsdom are not paint timings.

## Executed

`lane.sh app q3-app2 -- pnpm --filter @orvlet/ui perf:render -- --runs 3 --target electron --throttle 4` exited 0 with
Electron 41.0.3; receipt `docs/parity-workstreams/receipts/q3-app2-20261030/row2254/electron-throttle4.md`.
