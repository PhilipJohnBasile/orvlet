# Stale-chunk error recovery (row 2114)

`isChunkLoadError` (`packages/ui/src/chunkLoadError.ts`) recognizes a lazy panel whose dynamic import
failed after an update (`Failed to fetch dynamically imported module`, `Importing a module script
failed`, `Loading chunk N failed`, CSS chunk failures, `ChunkLoadError`). `ScopedErrorBoundary`'s
panel and compact fallbacks then offer Reload (page reload) instead of Retry, because Retry would
render with the same stale module reference. The boundary is scoped, so other panes stay usable.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/staleChunkRecovery.row2114.test.tsx` (3 pass)
- Real Electron: `tests/fixtures/preview-polish-real-app.row2079.mjs` renamed the built editor chunk (restored afterwards), opened a file, and the panel showed "This section ran into a problem" with only **Reload app**, the import error text, and a usable composer.
