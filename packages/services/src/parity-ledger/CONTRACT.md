# parity-ledger contract

`IParityLedgerService` (channel `parity-ledger`) is the only public entry point into the module
(full behavior: `specs/project-parity-ledger.md`):

- **Single Local Host owner.** `ParityLedgerService` on the Local Host is the only writer of ledger
  files under `<workspace>/.orvlet/parity-ledger/` or `<workspace>/docs/parity-data/`. The renderer
  projects returned snapshots and listens to `onDidChangeLedger`.
- **Workspace identity isolation.** Operations are keyed by `workspaceIdentity?.trim() || workspacePath`
  and never merge state across distinct remote identities merely because paths match. Attached remote
  workspaces are rejected cleanly without touching local files.
- **Append-only history.** `appendVersion` always writes a new `v(N+1)` entry and never mutates
  historical versions `v1..vN`.
- **Containment and hardened Git.** All workspace-relative paths (ledger directories, pinned source
  files, export folders) stay strictly inside the workspace root via symlink-safe containment checks.
  Git HEAD lookups run exclusively through `@orvlet/shared/node/hardened-git`.
- **Standalone sharing.** `exportBundle` writes a self-contained offline HTML viewer alongside structured
  `parity-data/` JSON files and `manifest.json` with zero external CDN dependencies.
