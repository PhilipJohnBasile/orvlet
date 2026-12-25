# Time-zone-aware memory recall (row 2521)

`resolveRelativeDate(phrase, now, timeZone)` (packages/shared/src/relative-time-recall.ts) resolves today, yesterday, "N days ago",
"last <weekday>" and "last week" (previous Monday to Sunday) in the user's IANA time zone and returns the resolved calendar date(s).
Executed: `pnpm exec tsx --test packages/shared/test/relative-time-recall.row2521.test.ts` -> 3 pass (same instant is Oct 30 in Los Angeles and Oct 31 in UTC; Tokyo; weekdays; weeks; unknown refused).
Not done: wiring into the memory recall tool and showing the resolved date in the UI.

## Wired into MemoryRecall (row 2521)

`MemoryRecall` takes an optional `when` phrase (today, yesterday, N days ago, last <weekday>, last week). It is resolved
with `resolveRelativeDate` in the Host's time zone, and only memories last updated on a day in that range are returned;
an unsupported phrase returns a plain explanation. The result states the resolved date and zone ("Time filter yesterday resolved to 2026-10-31 (America/New_York)."), which is what the tool card shows when opened. Tests: `memory-tools.test.ts` ("when=today ...") and `v4-memory-round-trip.test.ts` (real agent over stdio).
