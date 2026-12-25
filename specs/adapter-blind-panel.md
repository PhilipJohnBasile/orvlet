# Three-arm blind panel before an adapter ships (row 2734)

Source: owner's earlier project's discipline (MIT, owner-authored), ported as a library.

An adapter is judged blind against the base and the prompted base on held-out production prompts. It may be marked shipped only when its average rank beats the prompted base and it fabricates nothing. No judgements means no ship.

Implementation: `packages/shared/src/adapter-blind-panel.ts`. Test: `packages/shared/test/training-guards.row2734-2737.test.ts`. Local-only, no network, no telemetry.
