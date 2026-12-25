# Training-data source ledger (row 2737)

Source: owner's earlier project's discipline (MIT, owner-authored), ported as a library.

Every source records licence, lane (ship, research-only, held) and provenance. A model trained on any non-ship source is labelled research-only and export as shippable is refused until replaced.

Implementation: `packages/shared/src/training-source-ledger.ts`. Test: `packages/shared/test/training-guards.row2734-2737.test.ts`. Local-only, no network, no telemetry.

Main's earlier port is the validator in `packages/shared/src/training-source-ledger.ts`; `trainingSourcesRow2737.ts` adds the stored per-adapter list. Each adapter record can keep `trainingSources`; the Train → Adapters card shows a Shippable or Research only label with its reason and edits the list; `exportAdapterBundle` is refused (naming the offending source) unless every source is in the ship lane or the export is marked research-only; the bundle manifest and model card carry the label and sources. Real run: `docs/parity-workstreams/receipts/n9-20261031/row2737`.
