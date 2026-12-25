# Adaptive routed-expert count (top-p) for Naive-N0.5 MoE (row 2362)

Opt-in. `ORVLET_ENGINE_EXPERT_TOPP=<p>` with 0 < p < 1 (and optional `ORVLET_ENGINE_EXPERT_TOPP_MIN`, default 2)
makes `NativeNaiveN05Router` keep, per token, only the smallest prefix of its selected experts (strongest
first) whose preceding weight is below `p` of the token's routing weight, but never fewer than the
minimum. A dropped expert's index becomes the token's strongest expert (already selected, so no extra
bank is read from SSD) and its weight becomes zero; kept weights are rescaled to the original sum. Array
shapes do not change. Unset, 0, 1 or invalid: behaviour is unchanged.

## Acceptance
A streamed-pack run with a cutoff reads fewer expert bytes per token than the unchanged router
(`expertCacheAtEnd.readBytes` in the benchmark metrics) at equal quality on a fixed eval; both numbers
are reported.

## Executed
- `swift test --filter NativeExpertTopPRow2362Tests` (3/3: parsing, tail drop with rescale, no unselected
  expert is ever referenced).
- `scripts/moe-expert-topp-row2362.mjs` against streamed `OsaurusAI--Naive-N0.5-Flash-JANGH2` (`wiredLimitGB: 38`,
  `weightResidency: "streaming-routed-experts"`, `24.1 GB` routed-expert cache, `2,964` resident experts out of `12,032`)
  comparing unchanged `top-k` routing against `ORVLET_ENGINE_EXPERT_TOPP=0.80` (`ORVLET_ENGINE_EXPERT_TOPP_MIN=2`) in
  separate cold-expert-cache `orvlet-engine` processes (`docs/parity-workstreams/receipts/row2362-20261114/report.json`):
  - Armed `EngineRequestFlow` cold probe (`expertCacheAtEnd.readBytes - expertCacheAtAdmission.readBytes`):
    `165,076,271,104` bytes (`1,078,929,876` bytes/token, `10,468` misses) unchanged vs `146,192,252,928` bytes
    (`1,029,522,908` bytes/token, `7,297` misses) with `top-p = 0.80`.
  - Fixed deterministic `math` quality suite (`temperature: 0`, `thinking: false`, 12 tasks): `12/12 (100.0%)` at
    `4,929,726,464` expert read bytes/output token (`749,318,422,528` bytes, `76,525` misses, `0.42` tok/s) unchanged vs
    `12/12 (100.0%)` at `3,597,688,584` expert read bytes/output token (`712,342,339,584` bytes, `63,617` misses, `0.56` tok/s,
    `-27.0%` bytes/output token) with `top-p = 0.80`.
