# FLUX.1 real-checkpoint acceptance (parity row 1203)

## Goal

Verify the existing local FLUX.1 pipeline through the engine's production image-generation HTTP route
with a real Diffusers checkpoint on Apple Silicon Metal. The test uses weights already present on
the machine; it never downloads model files.

## Test inputs and behavior

`packages/desktop/native/orvlet-engine/Tests/OrvletEngineTests/FluxRealGenerationAcceptanceV153Row1203Tests.swift`
uses `ORVLET_ENGINE_TEST_FLUX_HOME` and `ORVLET_ENGINE_TEST_FLUX_MODEL` to select a local Hugging Face
cache home and the exact configured model id. If either value is absent, the optional acceptance
test reports a skip. If both are supplied, a missing or unsupported model is a failure, not a skip.

The test requires MLX's default device to be GPU/Metal and the chosen model family to be FLUX. It
runs two separate requests through `POST /v1/images/generations`: the first loads and warms the real
checkpoint; the second measures generation workspace while weights stay resident. By default the
requests use the native 1024×1024 size and pipeline-default steps. Optional environment overrides
can select a supported size and step count for diagnosis.

Each response must name the configured model, report its effective size and steps, contain the
requested seed and PNG output format, and decode to the requested dimensions. The warm request's
MLX peak active memory above its post-warm resident baseline must fit inside
`ImageMemoryPolicy.working(.flux, width, height)`. The test reports the observed peak, baseline,
workspace and admission allowance so the estimate can be reviewed against a real run. Run this
filtered acceptance test without concurrent MLX inference because `Memory.peakMemory` is process-wide.

## Evidence boundary

`ImageParityTests.fluxMatchesDiffusers` uses random-weight fixtures and establishes component
numerics, not checkpoint acceptance. Real-checkpoint acceptance was run on 2026-10-17 with the
black-forest-labs/FLUX.1-schnell diffusers snapshot in the local Hugging Face cache (M5 Max, 128 GB):
1,024 × 1,024, 4 steps, warm generation 8.1 s, resident 33.65 GB, measured working memory 5.63 GB
against a 9.66 GB allowance. Receipt:
`docs/parity-workstreams/receipts/ledger-close-20261017/row1203.md`.
