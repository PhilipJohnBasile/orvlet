# Background activity profile (ledger row 3175)

Settings > General > **Background activity** chooses how often Orvlet refreshes state in the background and
when it pauses: **Balanced** (60 s refresh and health checks; pause in Low Power Mode and while the screen is
locked), **Performance** (15 s and 30 s; never pauses), **Battery saver** (300 s; pauses on battery, in Low
Power Mode and while locked) and **Custom** (refresh and health seconds between 5 and 3600, and three pause
switches). The choice is kept in the window profile's local storage (`orvlet-background-activity`).

## Local MCP changes

An authorized caller of `environment_preferences_update` can request Balanced, Performance or
Battery saver. Main observes the local environment preferences file in the same directory as the
desktop settings. Each window subscribes before reading through the platform service. Only a
validated preset and change ID cross this boundary. Missing, oversized, linked, unreadable or
malformed records leave the current choice alone.

The window remembers the last applied change ID with its profile and keeps all custom values.
Overlapping notifications from the same file write share one baseline. Choosing a profile while
a read is pending takes precedence over that read and any newer overlapping read. A window
that applies a preset keeps the custom values most recently saved by any window. Manual
profile changes and edits to individual Custom fields merge with the latest saved record
including its applied request ID. Unavailable storage leaves the in-memory record usable.
Changing the preference in Settings takes precedence over a previous MCP request, even after
reopening the window or updating some other environment preference. A new explicit request
for the same preset is a new choice. The desktop never writes to the MCP preferences file.
`environment_read` describes the stored environment request and does not inspect a window's
local overrides. Other environment preferences continue to use the MCP store alone.

## Power and refresh behavior

- `packages/shared/src/background-activity.ts` resolves profile + power state to the interval of each check or
  a pause (`resolveBackgroundActivity`). A running agent turn or other user-started foreground work is never paused
  or throttled by background policy.
- Power, thermal, and memory pressure signals stay local on this Mac (nothing is uploaded):
  - **Electron (`packages/desktop/src/main/idleTaskSignals.ts`)**: Main tracks `lock-screen`/`unlock-screen`, reads
    `pmset -g` once a minute for Low Power Mode, exposes `IdleTaskSignals` via `getIdleTaskSignals`, and provides
    event-driven background throttle evaluation (`evaluateBackgroundPowerThrottle`, `createIdleTaskPowerThrottleMonitor`)
    covering thermal state (`fair` -> 2x backoff; `serious` -> pause + 3x backoff; `critical` -> pause + 4x backoff),
    Low Power Mode (pause + 3x backoff), battery (`on-battery`, 2x backoff), CPU speed limit, and memory pressure
    (`warning` -> 2x backoff; `critical` -> pause + 4x backoff).
  - **Native macOS shell and UI (`packages/ui/src/hooks/useBackgroundActivity.ts`)**: `useBackgroundActivity` subscribes
    to `platform.onMemoryPressure` (`"warning" | "critical"`, decaying back to `"normal"` after a bounded quiet window)
    and samples `platform.getSystemTelemetry` (`thermalState`, `isLowPowerModeEnabled`) when available, falling back
    cleanly to `platform.getIdleTaskSignals` (and combining both when both exist). `isLowPowerModeEnabled` feeds the
    profile's Low Power Mode pause rule; `thermalState === "fair"` and `memoryPressure === "warning"` throttle periodic
    background intervals by 2x (clamped to `BACKGROUND_INTERVAL_LIMITS.max`); `thermalState === "serious" | "critical"`
    and `memoryPressure === "critical"` pause periodic background polling (`refreshMs: null, healthMs: null`) while
    always preserving user-started foreground work (`preservesForegroundWork: true`). Listeners and timers are
    ref-counted per platform instance and disposed cleanly on unmount to prevent leaks and render/broadcast loops.
- **Privacy-safe lifecycle trace markers (`packages/desktop/src/main/desktopPerformanceTrace.ts`)**: Electron's local
  performance tracing module records bounded, structured lifecycle signposts (`appLaunch`, `hostReady`,
  `firstThemedPaint`, `panelPresent`, `hostRecovery`) with strict allowlisted scalar/enum attributes only (zero PII,
  file paths, URLs, or prompts) and enables `blink.user_timing` in local `contentTracing` captures.
- Consumers: the pull request status refresh (`useGitHubPullRequest`, interval = refresh) and the engine LAN
  sharing monitor (`EngineLanSharingCard`, interval = max(2 s, health)). Both stop while paused. The workspace settle
  HEAD lookup (`useWorkspaceSettle`, a local `git worktree list`, interval = max(settle clock, refresh)) follows the
  profile too and stops while paused or while the window is hidden; it runs once when it starts, when the set of
  worktree projects changes, and when it resumes.
- **Shared chrome ticker (`useBackgroundTicker` in `useBackgroundActivity.ts`).** Periodic UI chrome uses one ticker
  hook instead of its own `setInterval`. It never ticks while the document is hidden (`document.visibilityState`)
  and calls its callback once when it resumes so the view catches up. Background work (the default kind) also stops
  while the policy is paused; a foreground clock (the elapsed time of a running task) is never paused by the policy.
  Users: the sidebar task status elapsed time (`TaskRowStatusLabel`, 5 s, foreground; a task's status clock is
  dropped from memory one stale window, 30 s, after its last row unmounts), the Settled shelf clock
  (`useWorkspaceSettle`, 30 s), the HEAD lookup above, and the composer's "Every turn" chip
  (`AlwaysInstructionsChip`, max(30 s, refresh) as a fallback; it re-reads at once on window focus and on a
  settings broadcast). The Developer tools preference (`useDeveloperToolsVisibility`) has no timer: it re-reads on
  `storage`, focus, becoming visible and each pointer press. The sidebar's recent agent file edits read (`useRecentAgentFileEdits`,
  `specs/worktrees.md`, "Overlap warning") uses 10 s while a local task's turn runs and the refresh interval
  otherwise, and stops while paused or while the window is hidden. Orvlet has no periodic `git fetch` (every `fetch` in `packages/services/src/git/` runs
  on a user action: `gitBatchService.ts:78`, `gitRemoteBranches.ts:76`, `baseSync.ts:213`, `pullRequestCheckout.ts:155`) and a
  provider health timer only when the user chooses an interval (off by default, row 3200: `specs/provider-neutral-models.md`,
  "Provider health"); this row adds none.
- The status bar shows `Background: <profile>` and, while paused, `paused (on battery | Low Power Mode |
  screen locked)` (`data-testid="status-bar-background"`). Clicking it opens a profile menu right from the status bar
  to switch between Balanced, Performance, Battery saver, and Custom immediately through `useBackgroundActivityStore`,
  or jump to Settings → General to configure custom intervals and pause switches.

## Verification

- `packages/shared/test/backgroundActivity.row3175.test.ts`: pure profile/power resolver.
- `packages/ui/test/useBackgroundActivity.test.tsx`: `getSystemTelemetry` (`thermalState` fair/serious/critical,
  `isLowPowerModeEnabled`), `onMemoryPressure` (`warning`/`critical` + bounded decay + disposal), fallback to
  `getIdleTaskSignals`, foreground work preservation, and leak-free ref-counted subscription cleanup.
- `packages/desktop/test/idleTaskSignalsAndPerformanceTrace.test.ts`: Electron thermal/Low-Power/memory-pressure
  alignment in `idleTaskSignals.ts` and privacy-safe lifecycle signposts in `desktopPerformanceTrace.ts`.

## Not run
Pausing on battery, in Low Power Mode, under thermal pressure, memory pressure, and while locked needs the Mac in
that state; unit tests exercise the hook, resolver, and Main-process throttle/trace logic without launching Electron.
