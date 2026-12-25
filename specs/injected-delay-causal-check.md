# Injected-delay causal check (row 2663)

Status: harness, analysis rule and a real engine arm. It measures; it changes no serving default.

Origin (ideas only, no code): an earlier engine project's delay-study registration (`stage2-v4-registration.md`,
MIT; NOTICE.md): to learn whether expert-read time drives decode latency, inject a known delay into every
expert read and test whether decode latency rises, in randomized complete blocks with a manipulation check,
instead of inferring from a passive bandwidth number. Source result: 16 ms per read, 5 paired blocks, mean
+365.2 s decode latency (95% CI [359,369] s), CONFIRMED for one 8K/warm condition only.

## Commands

Analysis rule and stand-in arm:
`node scripts/injected-delay-causal-check.mjs [--pack <dir>] [--doses-ms 0,4,10,16] [--blocks 5]
[--tokens 24] [--reads-per-token 8] [--block-mb 4] [--seed 1] [--arm-command "<cmd>"] [--json]
[--out file]`
Re-analyse an existing arms file with the same registered rule:
`node scripts/injected-delay-causal-check.mjs --report arms.json --out report.json`

Real engine arm (streamed GreenBitAI GLM-5.3-Flash paged experts):
`ORVLET_ROW2663_FOLDER=$HOME/...GreenBitAI--GLM-5.3-Flash-4bit-paged ORVLET_ROW2663_OUT=<receipt> \
  lane.sh run <lane> -- swift test --skip-build --filter InjectedReadDelayRow2663Tests`

- One block runs every dose once in a seeded random order; each arm reuses one loaded model so the
  comparison is the injected delay, not a reload.
- `NativeGreenBitExpertStore` adds `ORVLET_INJECTED_READ_DELAY_US` after every completed expert
  record read (benchmark instrumentation only; 0 by default) and records each read's completion
  latency. Doses are set through `injectedReadDelayMicros`.
- Decode is measured from the first streamed token to the last; prefill is excluded. `ioP50Ms` is the
  median record-read completion time of that arm (the manipulation check).
- `--arm-command` remains for other engines and reports the same three fields on stdout.

## Analysis rule (registered before data, written here before the first run)

Valid blocks have every dose. Manipulation check: median `ioP50Ms` by dose strictly increasing. Outcome:
paired difference (highest dose minus zero dose) of `decodeSeconds` per block; report median, mean, min,
max and the two-sided 95% t interval on the mean. CONFIRMED when the manipulation check holds, at least
3 valid blocks, every paired difference is positive and the interval lower bound is above 0. REFUTED when
the check holds and the interval upper bound is below 10% of the expected added time
(`tokens x reads x dose`). Otherwise INCONCLUSIVE. The licensed conclusion is only that added read
completion delay raises decode latency under the tested condition; it is not a bandwidth, intercept or
compression-payoff claim.
