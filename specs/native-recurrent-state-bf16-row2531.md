# Half-size recurrent-state cache (row 2531)

Setting: Settings → Model library → "Keep recurrent-state caches at half size" (`orvletRecurrentStateBF16`, default off) →
engine option `recurrentStateBF16` → `NativeRecurrentCheckpoints.halfSizeState`. When on, each hybrid prompt checkpoint
(Gated DeltaNet / `MambaCache` states) keeps its float32 arrays as bfloat16 (half the bytes) and `restore` widens them back to
the layer's dtype. A restored request is then bfloat16-accurate: within tolerance of float32, not bit-identical (off keeps the
exact contract of "Qualified hybrid prompt reuse").

Executed: `swift test --filter NativeRecurrentStateBF16Row2531Tests` 3/3 on the tiny random-weight Qwen3.5 hybrid network:
chunk checkpoints 823,296 -> 411,648 bytes and end checkpoint 411,648 -> 205,824 (exactly half); restored state widened to
float32 with worst error 0.27% of the largest value; a resumed request vs a cold run: worst relative logit error 4e-6, same
tokens. `NativeRecurrentPromptCheckpointsTests` (default-off exactness) still passes.
`tests/orvlet-engine-recurrent-state-bf16-row2531.test.ts` 2/2 (options wire, settings default/validation).
Real 27B run (2026-11-02, receipt `docs/parity-workstreams/receipts/muse-2531`): Qwen3.8-27B-4bit, same two-turn
conversation with the option off and on; `/v1/cache/stats` partition bytes 686,789,632 -> 535,794,688, a 144 MiB
difference over the two retained chunk checkpoints (72 MiB per cached state; the model's float32 recurrent state is
48 layers x 48x128x128 = 144 MiB, halved exactly; the row's "about 153 to 81 MiB" adds the already-16-bit convolution
state). Greedy replies identical in both modes; the option was set via the control-channel hello, not by clicking the
settings switch in Electron.
