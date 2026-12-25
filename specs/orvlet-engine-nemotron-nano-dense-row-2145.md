# Nemotron Nano dense-hybrid load (row 2145)

## Problem

Nemotron 3 Nano 4B and Nemotron Nano 9B v2 are dense `nemotron_h` hybrids (Mamba-2 `M`, attention
`*`, relu² MLP `-`; no `E` block). The pinned `mlx-swift-lm` `NemotronHConfiguration` decodes the
mixture-of-experts keys as required, so the engine refused both at `config.json`. The 9B v2 chat
template also names its tool-call loop variable `call`, which the pinned swift-jinja reads as a
call block.

## Behaviour

- `NativeQwenArchitectureRegistration` registers `nemotron_h`. `denseNemotronHConfiguration`
  validates the hybrid pattern (only `M`, `*`, `-`, `E`; at least one `M`) and, only when the
  pattern has no `E` block, fills the four absent MoE keys with the inert value 1. They are never
  read because no router is built. Patterns with `E` blocks and all declared keys are unchanged.
- `ChatTemplateRepairs` gains `nemotron-call-variable`: for a template carrying `<TOOLCALL>[` and
  the two exact `call` loop edits, it renames the variable to `tool_call` in memory only.

## Executed

Real weights on `$ORVLET_LOCAL_MODELS_DIR`, lane p6-arch, `NemotronNanoRow2145Tests`
(`ORVLET_ROW2145_FOLDER`), logs in `docs/parity-workstreams/receipts/p6-arch-20261030/2145`.
See the receipt README for the per-test results.

## Not run

NVFP4 Nano 9B v2 (the owner-listed artifact is BF16); FP8 Nano 4B; Electron fixture.
