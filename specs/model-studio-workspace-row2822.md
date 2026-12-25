# Model Studio workspace (row 2822)

Train → Model Studio lists Data (datasets by SHA-256), Runs, Models (adapters, derived builds, pretrained, distilled), Evals and Registry, each entry with its state and a next-step button that scrolls to the Train card doing it (`buildStudioWorkspace`, pure, from the same state the Train tab already holds), and a strip with this Mac memory, the engine state and footprint, the running fine-tune peak and free disk (`studioResources`).

## Verification
`tests/studio-workspace-row2822-2823.test.ts`; real app receipt `docs/parity-workstreams/receipts/n12-20261031/row2822/`.

## Not run

- Registry rows beyond one lifecycle record; remote workspaces.
