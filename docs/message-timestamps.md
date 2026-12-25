# Message times

Open **Settings → Appearance → Message time format** to choose **System**, **12-hour** or
**24-hour**. System follows the operating environment's hour cycle. All options show the viewer's
local time zone; there is no selectable time-zone setting.

Prompt and reply timestamps have full-date tooltips and exact ISO instants in semantic `<time>`
elements. A turn footer shows **Completed** or **Ended** when its actual terminal event time is
recorded, including turns without text replies. Tool and reasoning rows do not acquire message times.

Some historical ordering clocks are reconstructed from sequence numbers. These are omitted from
the display, as are inferred historical completion times, missing instants and invalid dates.
Optional `recordedAt`/`recordedEndedAt` protocol fields distinguish recorded facts without changing
the existing `createdAt`/`endedAt` ordering or duration calculations. Old Host snapshots lacking
the new fields show no label.

The preference uses the existing settings owner and persistence path. It preserves other saved
preferences and does not rewrite message history, remote identity or approvals.

## Qualification

Nine focused checks and 27 existing projection/preference regressions passed. An isolated actual
Electron instance exercised production conversation/settings components through validated fixture
IPC and the real file-backed settings service. System/12/24 changes, exact recorded prompt/reply/
completion instants, legacy omission and a separate process restart passed. Restart retained
24-hour format with zero settings writes. The fixture styling is not the installed application's
visual acceptance.

The same check exposed a browser-entry defect: Node dot-settings and managed-policy loaders were
exported by the browser-safe services entry. They now belong to `@orvlet/services/node`; the
desktop Host imports them there. Twelve service/boundary regressions passed, including a browser
bundle initialized without a `process` global.

Reproduce in the checked-out toolchain:

```sh
mise exec -- node scripts/verify-message-timestamps.mjs
```

This qualifies the local workflow with fixture event rows. Live agent/remote Host/reconnection,
model inference and packaged-app acceptance were not exercised. See the
[timestamp contract](../specs/message-timestamps.md).
