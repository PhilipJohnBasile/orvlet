# Apple Silicon Roofline Simulator & Concurrency-Knee Load Profiler (rows 3282, 3283)

## Goal

Provide two complementary local-first capacity planning and serving diagnostics tools without fabricating hardware counters or benchmark numbers:

1. **Interactive Apple Silicon Inference Physics / Roofline & KV-Cache Bandwidth Simulator (row 3282, promoting `science-001`)**: An offline physics calculator and visual simulator in Settings -> Model library that models compute-bound vs. memory-bandwidth-bound regimes, KV-cache memory growth, and context cliffs across Apple Silicon `M1`–`M6` chips, explicitly separated from committed measured same-Mac receipts.
2. **Multi-Agent Concurrency & Latency-Knee Load Profiler (row 3283, `kneebench` parity)**: An on-demand multi-stream benchmark sweep (`orvlet bench --concurrency-knee` CLI and an Engine Monitor UI diagnostics card) that measures TTFT p50/p95, ITL, aggregate tok/s, saturation knee, and parallel-slot/KV tuning recommendations against any user-selected local or LAN OpenAI-compatible server, emitting a structured JSON receipt.

## Part A: Roofline & KV-Cache Bandwidth Simulator (row 3282)

### Ownership and boundaries

- **Pure physics engine (`packages/shared/src/roofline-simulator.ts`)**: Pure, side-effect-free domain math exported from `@orvlet/shared/roofline-simulator` and `@orvlet/shared`. Zero I/O, zero network calls, deterministic outputs.
  - **Apple Silicon chip catalog (`APPLE_SILICON_CHIPS`)**: Covers `M1`, `M2`, `M3`, `M4`, `M5`, and `M6` families across `Base`, `Pro`, `Max`, and `Ultra` tiers with unified memory bandwidth (GB/s), FP16/BF16 GPU throughput (TFLOPS), and unified RAM capacities (GB). Every profile carries an explicit `specBasis: "published-apple-spec" | "projected-estimate"` field so future/unreleased tiers (such as `M6` or unshipped `M5 Ultra` configurations) are honestly labeled as projected estimates rather than hardware measurements.
  - **Hardware matching (`matchAppleSiliconChip`)**: Matches OS-reported `chipName` and `totalMemoryBytes` (already read locally via `getLocalMachineMemory()`) to the closest profile without touching the network.
  - **Dense and MoE parameter & KV-cache math**:
    - Distinguishes **total parameters** (weight footprint resident in unified memory) from **active parameters per token** (weights streamed per decode step for MoE vs. dense models).
    - Supports standard weight precisions (`FP16/BF16`, `Q8_0`, `Q6_K`, `Q4_K_M`, `Q4_0`, `MLX 4-bit`, `IQ3_XS`, `Q2_K`) using realistic effective bits-per-weight including block scales.
    - Supports both **symmetric** (`FP16/FP16`, `Q8/Q8`, `Q4/Q4`) and **asymmetric** (`Q8 K + Q4 V`, `Q8 K + TurboQuant-3 V`) KV-cache precisions with separate `keyBits` and `valueBits` byte accounting across `4K` (`4,096`) to `256K` (`262,144`) tokens.
    - Computes:
      - **Ridge point**: `ridgePointFlopsPerByte = (peakTflops * 1e12) / (memoryBandwidthGBps * 1e9)` (FLOPs/byte).
      - **Decode arithmetic intensity** at context length `L` and batch `B`: `(2 * activeParams * B) / (activeWeightBytes + B * kvBytesAtContext)`.
      - **Prefill arithmetic intensity** at prompt length `L_prompt`: `(2 * activeParams * L_prompt) / (activeWeightBytes + L_prompt * kvBytesPerToken)`.
      - **Regime classification**: `"compute-bound"` when arithmetic intensity `>= ridgePointFlopsPerByte`, otherwise `"memory-bandwidth-bound"`.
      - **Theoretical decode ceiling (tok/s)**: `min(memoryBandwidthBytesPerSec / (activeWeightBytes + kvBytesAtContext), peakFlops / (2 * activeParams))`, paired with a realistic sustained band (`75%` of ideal roofline) clearly tagged `provenance: "theoretical-physics-bound"`.
      - **KV growth curve**: sampled across `4K, 8K, 16K, 32K, 64K, 128K, 256K` tokens with resident GiB, KV GiB, active traffic GiB/token, and theoretical tok/s.
      - **Context cliff estimator**: reports both the **memory cliff** (token count where `totalWeights + kvCache + runtimeOverhead` exceeds usable unified RAM budget, 75% of selected unified RAM) and the **bandwidth cliff** (token count where KV-cache read traffic equals or exceeds active weight bytes, halving theoretical decode speed relative to zero-context decode).
  - **Theoretical vs. Measured separation**: `getMeasuredM5MaxReferenceReceipts()` projects committed same-Mac measurements from `SPEED_QUALITY_FRONTIER_SNAPSHOT` (row 2926) with `provenance: "measured-m5-max-receipt"` and the measurement date. The simulator never blends theoretical ceilings with measured speeds or presents physics bounds as measured runtime throughput.
- **Interactive UI (`packages/ui/src/models/RooflineSimulator.tsx` and `packages/ui/src/models/RooflineSimulatorCharts.tsx`)**:
  - Follows `DESIGN.md`: `text-ui-*` typography scale only, semantic CSS color tokens (`var(--color-*)`), no native `<select>`, no hardcoded hex colors, no inline `fontSize`.
  - Auto-prefills chip and unified RAM from `hardware.chipName` and `memoryTotalBytes` when available; allows manual chip/RAM override and sliders/controls for active parameters, total parameters (dense/MoE), weight precision, KV precision, and context length (`4K`–`256K`).
  - Renders clean SVG Roofline and KV-Growth/Context-Cliff charts plus prominent badges clearly separating **Theoretical Physics Estimate** from **Measured M5 Max Receipts**.
  - Uses container-width responsive grids (`@container`) and `min-w-0` children so selects, sliders, readouts, charts, and receipts never overflow horizontally inside narrow Settings/Models panes beside the app sidebar.
  - Mounted in Model library (`packages/ui/src/settings/model-library/LibraryTab.tsx`) under Capacity planning.

## Part B: Multi-Agent Concurrency & Latency-Knee Load Profiler (row 3283)

### Ownership and boundaries

- **Pure analysis & receipt contract (`packages/shared/src/concurrency-knee.ts`)**: Pure schema, URL locality guard, latency percentile math, saturation knee detection, and tuning recommendations exported via `@orvlet/shared/concurrency-knee` and `@orvlet/shared`.
  - **Target URL policy**: Only explicit user-selected loopback (`127.0.0.1`, `localhost`, `::1`, `*.localhost`) or RFC1918/ULA/link-local/`.local` LAN HTTP(S) OpenAI-compatible endpoints are permitted. No port-guessing, no LAN scanning, and no automatic requests at startup.
  - **Sweep levels**: Default `[1, 2, 4, 8]` concurrent streams (sorted, deduplicated positive integers up to `32`).
  - **Per-level metrics**: `completedStreams`, `failedStreams`, `ttftP50Ms`, `ttftP95Ms`, `itlP50Ms`, `itlP95Ms`, `meanItlMs`, `aggregateTokensPerSecond`, `perStreamTokensPerSecond`, `wallTimeMs`, `totalOutputTokens`.
  - **Saturation knee detection (`detectConcurrencyKnee`)**:
    - Uses the lowest concurrency level with successful streams as baseline (`baselineItlMs`, `baselineAggregateTps`).
    - Evaluates each higher concurrency level in order; marks saturation at the first level where:
      1. `meanItlMs > baselineItlMs * 2.0` (inter-token latency spikes `> 2x` baseline), OR
      2. Marginal aggregate throughput gain flattens (`(level.aggregateTps - prev.aggregateTps) / prev.aggregateTps < 0.15`), OR
      3. Stream failures occur (`failedStreams > 0`).
    - Sets `kneeConcurrency` to the highest concurrency level before saturation (the recommended operating point) and records `saturatedAtConcurrency`, `reason`, and a plain-English summary.
  - **Tuning recommendations (`buildConcurrencyRecommendations`)**: Emits actionable recommendations for parallel slot count (`maxParallelRequests` / `--parallel`), KV-cache precision (e.g., asymmetric `Q8 K / Q4 V` when multi-stream KV pressure drives ITL/TTFT growth), and per-slot context sizing.
  - **JSON receipt**: `object: "orvlet.benchConcurrencyKnee"`, `schemaVersion: 1`, containing endpoint, model, parameters, per-level summaries, detected knee, and recommendations. Secrets/API keys are never persisted in the receipt.
- **Node load driver (`packages/services/src/bench/concurrencyKneeRunner.ts`)**:
  - Executes `N` simultaneous streaming `POST <baseUrl>/chat/completions` (`stream: true`, `temperature: 0`, `max_tokens`) requests per level with unique per-stream nonces so multi-agent workloads do not collapse onto a single cached prefix.
  - Measures per-stream TTFT (request dispatch to first non-empty text/reasoning delta) and per-token inter-token latency (time between consecutive token deltas), respecting `AbortSignal` and per-request timeouts.
  - Auto-discovers the first chat model from `GET <baseUrl>/models` when `model` is omitted.
  - Exposed to desktop/web UI through `LocalRuntimeOperations.runConcurrencyKneeBenchmark` on `IProviderSettingsService` so the renderer never makes direct HTTP calls.
- **CLI surface (`apps/orvlet-cli/packages/cli/src/bench-command.ts`, `bench-concurrency-knee.ts`)**:
  - `orvlet bench --concurrency-knee --url <http://host:port/v1> [--model <id>] [--levels 1,2,4,8] [--prompt-tokens N] [--max-tokens N] [--key-env ENVVAR] [--output <receipt.json>] [--json]`.
  - Also accepts `orvlet bench concurrency-knee ...` as an alias.
  - Exit codes: `0` when at least one level produced measured streams, `1` when the target could not be measured, `2` for usage/validation errors.
- **Engine Diagnostics UI (`packages/ui/src/settings/ConcurrencyKneeCard.tsx`)**:
  - Wired into `packages/ui/src/settings/model-library/EngineMonitorTab.tsx` (Engine Monitor / Diagnostics).
  - Never starts the Orvlet Engine or sends network requests until the user explicitly clicks **Run concurrency sweep**.
  - Displays per-level TTFT p50/p95, ITL, aggregate tok/s, detected saturation knee, tuning recommendations, and the structured JSON receipt preview.
  - Uses container-width responsive grids (`@container`) and `min-w-0` children so inputs and diagnostics stay within the Settings/Models column without right-edge clipping.

## Failure semantics

- Invalid URLs, non-local/non-LAN hosts, empty or invalid `--levels`, or unreachable endpoints fail closed with plain-English messages and exit code `2` (usage) or `1` (unreachable/unmeasured).
- If an endpoint requires bearer authentication (`HTTP 401`/`403`), the CLI instructs the user to supply `--key-env <ENVVAR>` without printing or saving any secret value.
- Partial stream failures at high concurrency are recorded in `failedStreams` and trigger saturation detection rather than crashing the sweep.

## Verification

- Unit tests for `roofline-simulator.ts` covering M1–M6 profiles, hardware auto-match, dense vs. MoE active-parameter math, symmetric & asymmetric KV-cache bytes (`4K`–`256K`), compute-bound vs. memory-bandwidth-bound ridge classification, memory/bandwidth context cliffs, and separation of theoretical bounds from measured M5 Max receipts.
- UI tests for `RooflineSimulator.tsx` verifying interactive chip/parameter/KV/context controls, SVG chart rendering, prominent Theoretical vs. Measured badges, and `DESIGN.md` typography/token compliance.
- Real local loopback mock OpenAI SSE server integration tests for `concurrencyKneeRunner` and `orvlet bench --concurrency-knee` proving concurrent `1, 2, 4, 8` stream sweeps, accurate p50/p95 TTFT and ITL computation, saturation knee detection under simulated contention, tuning recommendations, and JSON receipt emission.
- UI tests for `ConcurrencyKneeCard.tsx` verifying explicit user trigger (no mount-time requests), result rendering, knee readout, and `DESIGN.md` compliance.
- Verification gates: `pnpm typecheck`, `pnpm --filter @orvlet/bootstrap build && pnpm --filter @orvlet/cli typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, and `node scripts/check-workspace-freshness.mjs`.
