# verifier-gated-sft (row 2742)

Samples N outputs per brief, keeps the best passing one as the SFT target, mixes in gold-plus-two-distractor grounding pairs, and records each candidate score.

Implementation: `packages/shared/src/rejection-sampling-sft.ts`. Local only; no network, no telemetry. Ported as concepts from the owner-authored earlier project (MIT) under Apache-2.0.
