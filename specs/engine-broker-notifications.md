# Engine-broker desktop notifications (row 2699)

The unified-memory lease broker (specs/unified-memory-lease-broker.md) already logs `refusal`, `stuck` and `unleased` events. A desktop notification is shown for each of them, even with the window closed, unless the setting is off.

- Default (`enabled: true`, `includeRoutine: false`): `refusal` (a request waited too long and was refused), `stuck` (a drained holder did not free its memory) and `unleased` (a model loaded outside the broker's control).
- `includeRoutine: true` also notifies every `drain`, `unload` and `reattach-expired`.
- Content is redacted like the event log: engine label, model name and the event reason only; never prompts or credentials.
- Repeats of the same event type for the same engine and lease are suppressed for 60 s.
- Policy: `packages/shared/src/engine-broker-notifications.ts` (pure). Main wraps the broker's event log
  (`engineBrokerNotifier.ts`, installed by the memory-lease IPC) and shows the Electron notification;
  a notification failure never affects the log.
- Settings (app settings, read by Main at startup and applied on change through
  `setEngineBrokerNotificationSettings`): `orvletEngineBrokerNotifications` (default on) is the master
  switch and `orvletEngineBrokerNotificationsIncludeRoutine` (default off) adds the routine events.
  Both are edited in Settings → Local models → Memory leases, on the broker's own page.
