# Speed and quality frontier against every competing engine (row 2926)

Goal: a re-runnable, same-Mac benchmark and deterministic receipt aggregator that plots decode tokens per
second against quality score for each top model family, compares Orvlet Engine's best variants against
every competing engine (`mlx-lm`, `llama.cpp`, `lm-studio`, `ollama`, `splash`, `kapitsa`, `mtplx`,
`omlx`), states honestly whether Orvlet is on or beyond the best competitor's speed-quality frontier, and
lists the concrete gap and remediation plan wherever it is not. The chart is shown in the app
(Settings -> Local models -> Orvlet Engine, "Speed and quality against other engines") and on the
website's Orvlet Engine page (`/model-lab/engine/`).

## Ownership and boundaries

- **Pure domain rules and validation** (`packages/shared/src/speed-quality-frontier.ts`): owns the
  canonical engine registry (`REQUIRED_COMPETITOR_ENGINES`), runtime snapshot validation
  (`validateFrontierSnapshot`), Pareto dominance (`frontierDominates`), Pareto frontier calculation
  (`computeParetoFrontier`), per-family standing & gap evaluation (`evaluateFamilyStanding`), and
  summary aggregation (`summarizeFrontierSnapshot`). Pure TypeScript with zero I/O.
- **Snapshot artifact** (`packages/shared/src/speed-quality-frontier-snapshot.ts`): checked-in,
  machine-generated static snapshot consumed by the app. Never fetched over the network at runtime.
- **Re-runnable live benchmark** (`scripts/frontier-bench-row2926.mjs`): runs one model family per
  invocation on this Mac with isolated decoy `HOME` directories per engine, measuring greedy quality on
  the fixed 20-item local suite plus decode and prefill tokens per second.
- **Re-runnable deterministic aggregator** (`scripts/build-speed-quality-frontier.mjs`, plus
  `scripts/frontier-render-row2926.mjs` for single-directory `frontier-bench` outputs): ingests ONLY
  genuine recorded same-Mac receipts committed in the repository (`docs/parity-workstreams/receipts/**`)
  plus optional `--frontier-dir <dir>` outputs from `scripts/frontier-bench-row2926.mjs`. Writes:
  1. Validated JSON dataset (`docs/parity-workstreams/receipts/row2926-speed-quality-frontier/frontier-snapshot.json`),
  2. App snapshot module (`packages/shared/src/speed-quality-frontier-snapshot.ts`),
  3. Public-boundary-safe website dataset (`website/src/data/speed-quality-frontier.json`) and static
     SVG fallback (`website/src/assets/speed-quality-frontier.svg`).
- **App UI** (`packages/ui/src/settings/local-models/SpeedQualityFrontier.tsx` and
  `SpeedQualityFrontierChart.tsx`): interactive SVG Pareto frontier scatter/step chart using semantic
  CSS tokens and `text-ui-*` typography, family selector tabs with keyboard navigation, hover and
  keyboard-focusable data points with live readout, accessible data table, and per-family gap/plan
  disclosure list. Never starts the engine or hits the network.
- **Website UI** (`website/scripts/frontier-render.mjs`, `website/src/frontier.css`,
  `website/src/pages/model-lab-engine.html`, `website/src/site.js`): renders the matching frontier chart
  section from `website/src/data/speed-quality-frontier.json` at build time with zero inline `style=""`
  attributes, zero private repo paths or row identifiers, progressive-enhancement family tabs, focusable
  points, accessible data table, and per-family gap/plan disclosures.

## Honesty and Pareto invariants

1. **Zero fabricated scores**: every numeric value (`decodeTps`, `prefillTps`, `quality`) must come
   verbatim from a committed same-Mac receipt file on disk. Receipts that measured speed without a
   quality suite MUST keep `quality: null` and NEVER synthesize a placeholder quality score.
2. **Same-Mac only**: published numbers from other machines (such as `published` tables in historical
   comparison notes) are never ingested as measured points.
3. **Required competing engines**: every family tracks all eight competing engines (`mlx-lm`,
   `llama.cpp`, `lm-studio`, `ollama`, `splash`, `kapitsa`, `mtplx`, `omlx`). Any engine without a
   valid measurement for that family appears in `notMeasured` with its concrete reason (e.g., not
   installed, timed out, failed, or isolated-home wrapper unproven).
4. **Pareto dominance**: for points with both `decodeTps > 0` and finite `quality` in `[0, 1]`, point
   `a` dominates `b` iff `a.decodeTps >= b.decodeTps && a.quality >= b.quality && (a.decodeTps > b.decodeTps || a.quality > b.quality)`.
5. **Four explicit family standings**:
   - `on-frontier` (`onOrBeyond: true`): Orvlet and at least one competitor both have measured
     `decodeTps > 0` and finite `quality` on the same quality suite, and no competitor dominates
     Orvlet's best variant.
   - `trailing` (`onOrBeyond: false`): Orvlet is dominated by a competitor on measured `(decodeTps,
     quality)`, OR on same-Mac speed-only measurements Orvlet trails a measured competitor (or failed
     to run while a competitor succeeded). Always carries an exact `gap` and concrete `plan`.
   - `partial` (`onOrBeyond: false`): genuine same-Mac measurements exist (for example speed-only
     multi-engine runs where Orvlet leads decode speed, or Orvlet-only quality+speed runs without
     measured competitors), so the full speed-quality frontier is not yet proven. Always carries
     concrete missing-axis / missing-engine gap notes and a re-runnable `plan`.
   - `unmeasured` (`onOrBeyond: false`): no engine has been measured yet for this family.
6. **Chart honesty for speed-only points**: points with `quality: null` are plotted at their true
   `decodeTps` on a visually separated "Quality unmeasured" band below the 0%–100% quality plot area,
   never placed inside the scored quality region.

## Method (live benchmark, decided 2026-11-09, updated 2026-11-20)

- One family per run (`scripts/frontier-bench-row2926.mjs`), so each run fits one exclusive GPU cell.
  The family names one MLX folder, optionally one GGUF file and a DFlash2 draft; every engine reads
  those same files.
- Engines: Orvlet (plain, MTP depth N, DFlash2), mlx-lm (`mlx_lm.server`), llama.cpp (`llama-server`),
  Ollama (private `OLLAMA_MODELS` and port, model created from the same GGUF), Splash (`splash serve
  --model-dir`, with the DFlash2 draft when one exists), MTPLX (`mtplx quickstart --mtp`), oMLX (scratch
  base path and model shim), rapid-mlx (`rapid-mlx serve`), LM Studio and Kapitsa. Each engine gets its
  own decoy `HOME` under the output folder; no engine's own configuration on the machine is read or
  changed.
- Quality: a fixed 20-item local suite (arithmetic, units, facts, code output, logic and one JSON
  shape), greedy, thinking off, 48 tokens, one checkable answer each. The score is the share answered
  correctly.
- Speed: decode tokens per second over 256 greedy tokens after a ~1K-token prompt (median of two runs),
  and prefill tokens per second on a ~4K-token prompt. Every prompt carries a fresh tag so no engine can
  answer from a prompt cache.

## Failure semantics

- `validateFrontierSnapshot` rejects invalid numbers (`NaN`, `Infinity`, `decodeTps <= 0`, `quality`
  outside `[0, 1]`), inconsistent `onOrBeyond` flags (e.g., claiming `onOrBeyond: true` when no
  competitor has a scored quality measurement), or missing gap/plan text when `onOrBeyond` is `false`.
- `scripts/build-speed-quality-frontier.mjs` fails loudly with a non-zero exit code if any configured
  receipt fails JSON parsing or snapshot validation fails.

## Limits

- The 20-item local quality suite separates broken or badly quantized paths, not fine differences
  between strong models.
- Historical same-Mac receipts collected before the 20-item suite was added do not carry cross-engine
  quality scores; they are surfaced honestly as speed-only / partial until `frontier-bench-row2926.mjs`
  is run across all installed engines for each family.
