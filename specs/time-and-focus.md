# Time and focus: break reminders and quiet hours (ledger row 1658)

Settings → General → **Time and focus** offers two independent, off-by-default features. All timers
are local to Main; nothing is uploaded and no task is paused or delayed.

## Preferences (`packages/shared/src/time-and-focus.ts`)

- Stored in application settings as `timeAndFocus`:
  `{ version: 1, breakReminders: { enabled, activeMinutes (15–240, default 60), idleResetMinutes
  (2–60, default 5) }, quietHours: { enabled, start "HH:MM" (default 22:00), end "HH:MM" (default
  07:00), days (0 = Sunday …, default every day) } }`.
- Reads are tolerant field by field (`normalizeTimeAndFocus`): an invalid field takes its default and
  never resets other settings. Patches are strict (`timeAndFocusPatchSchema`). Absent means both off.

## Quiet hours

- A quiet period starts at `start` on a listed day and lasts until the next `end` (the next day
  when `end` is earlier than `start`). Equal start and end define no period. Local wall-clock time.
- While a period is active, Main's task-notification path (`dispatchTaskNotification`,
  `packages/desktop/src/main/desktopNotifications.ts`) asks `createQuietHoursHold`
  (`desktopQuietHoursHold.ts`):
  - **Task finished / failed** (and any other non-interaction status) is **held**: no banner, no
    sound, no Dock bounce. When the period ends, held notifications are delivered in order through
    the normal path (levels, focus routing, sound preferences, dedupe), skipping any whose window
    has closed. At most 100 are held; the oldest is dropped first. Turning quiet hours off (or
    changing the window so the period is over) delivers them immediately.
  - **Approval needed / question** shows no banner or sound; it still appears in the window's
    notification center, whose bell shows the unread badge (`specs/notification-center.md`), and the
    task's own approval UI is unchanged.
- Recording in the notification center is unchanged (it happens in the renderer before Main is
  asked), so nothing is lost. Scheduled tasks and automations keep running; only their
  notifications wait. The hold timer is bounded (re-checks at most hourly) and is cleared on quit;
  held items are not persisted across a relaunch (the notification center already lists them).

## Break reminders

- While enabled, Main (`desktopBreakReminders.ts`) checks once a minute: the system idle time
  (`powerMonitor.getSystemIdleTime()`, no permission needed) and whether an Orvlet window is focused.
  A stretch of continuous use grows while Orvlet is focused and the user is not idle; idle time of
  at least `idleResetMinutes` ends the stretch. Time with Orvlet in the background pauses the
  stretch without ending it.
- When a stretch reaches `activeMinutes`, one silent local notification "Time for a break" is shown
  and a new stretch begins. No reminder is shown during quiet hours. The interval timer exists only
  while the setting is on and is cleared on disable and quit.

## Verification

- `tests/time-and-focus.row1658.test.ts` under a simulated clock: normalization and strict patch,
  overnight and same-day periods with day filters, the hold decision per status, a task finishing
  during quiet hours delivered only when the period ends (with timers driven by the test), an
  approval badge-only, release on disable, the 100-item cap, and a break reminder after the
  configured active time that resets after idleness and waits during quiet hours.
- Real app: the Settings group renders and saves; a real banner during a real quiet period needs a
  person watching Notification Center.
