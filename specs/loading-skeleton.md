# Loading skeleton grace and restore retry (rows 2112 and 2113)

- `Skeleton` (`components/ui/skeleton.tsx`) is a sized placeholder for a content region. It is invisible
  for 300 ms (animation delay), then fades in over 150 ms (`.orvlet-skeleton` in `styles.css`;
  reduced motion shortens the fade), so reads that finish quickly never flash a placeholder.
  Spinners stay for single controls.
- `HydratingContent` (`components/ui/hydrating-content.tsx`) shows the skeleton alone while a region
  hydrates and adds a Retry button only after a 6 s stall window (`RESTORE_RETRY_GRACE_MS`); it never
  renders a spinner next to Retry, and renders its children once hydration ends.

## Mounted
`HydratingContent` replaces the timeline while a task's subscription is connecting (`SessionPane`; `data-stage` is
`waiting`, then `stalled` once Retry is offered). `SkeletonLines` replaces spinners and loading text in content
regions: the file tree's first listing, the Changes card's diff, plugin/skill/MCP/command/hook/subagent settings
lists (`PluginLoadingState`), the directory browser, the cost and session-info dialogs and the plugin
picker. Controls that load (buttons, selects, single fields) keep their spinner.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/loadingSkeleton.row2113.test.tsx` (3 pass)
- Real Electron: `tests/fixtures/preview-polish-real-app.row2079.mjs` (stylesheet: opacity 0 through 300 ms, 1 after the fade) and `tests/fixtures/restore-grace-real-app.row2112.mjs`: with the window's Local Host paused (SIGSTOP) while a task opened, the skeleton was invisible at 338 ms, visible at 1,242 ms, Retry appeared at 6,170 ms with no spinner at any point, and after SIGCONT the transcript loaded and the hydrating view was gone.

## Not run
- Remote connection dialogs still show their own inline progress text for fields being checked (single controls).
