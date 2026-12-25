# Plugin load failure status line

Ledger row 2557. A plugin that fails to load must not silently lose its tools: the chat says which plugin failed and why.

## Behaviour

- The session pane reads the workspace's plugin metadata through `pluginManagementService.listPlugins` (the existing
  `plugins/list` protocol call; no new network or polling). It re-reads when plugin surfaces change.
- Every diagnostic with severity `error` becomes one status line (`role="status"`, `data-testid="plugin-load-failure"`) in
  the bottom dock above the composer: `Plugin <name> failed to load: <message>`.
- `<name>` is the diagnostic's `pluginId`, else the new optional `pluginName` (the plugin folder's own name, derived in the
  Host from the diagnostic path; manifest paths resolve to the folder above `.orvlet-plugin`), else `unknown`.
- Absolute paths in the message are replaced by `<path>`, whitespace is collapsed and the message is capped at 240
  characters. Warnings are not shown. Identical lines are shown once.
- `plugins/list` diagnostics gain the optional `pluginName` field (additive, strict schema updated in `@orvlet/shared`).
- Nothing changes for plugin enablement, tool permissions or the Settings plugin page.

## Not covered

Errors raised after a plugin loaded (a plugin tool or hook failing mid-session) are not surfaced by this line; they
follow the normal tool-result and hook paths.

## Verification

Unit: `packages/ui/test/pluginLoadFailures.row2557.test.ts`. Real app: `tests/fixtures/plugin-load-failure-real-app.row2557.mjs`.
