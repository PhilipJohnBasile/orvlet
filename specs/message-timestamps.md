# Conversation message timestamps

## Ownership and display

The Host's persisted conversation event log owns time facts. The renderer shows the
`recordedAt` creation time for user-input rows and assistant messages, and the recorded
`turnHeader.recordedEndedAt` as **Completed** for completed turns. A cancelled or failed turn
uses **Ended**. It never substitutes the renderer clock, session time, another row,
or an estimated duration for missing completion time. Tool and reasoning rows do
not acquire message timestamps. Missing, zero, nonfinite or invalid date values
produce no label. Historical records remain unchanged.

The existing message action bar keeps reply creation time; prompt creation time is
shown below the prompt. Completion time appears at the end of the turn, including turns without a
text reply. The footer does not synthesize a message.

Each timestamp uses a semantic `time` element with the exact ISO instant in
`datetime` and an English full-date tooltip including the viewer's time zone.
Remote event instants are formatted in the viewer's local zone; remote identity,
ordering, admission and approval are unchanged. Display is read-only.

## Preference and persistence

Settings → Appearance exposes **Message time format**: **System**, **12-hour** and
**24-hour**. System follows the operating environment's hour cycle. All choices
use the viewer's local time zone; this is not a selectable time-zone feature.
Existing English interface date labels remain English. Explicit 24-hour uses
00–23 and explicit 12-hour uses 1–12 with AM/PM.

The existing settings service is the sole preference owner. The optional
`appearancePreferences.messageTimeFormat` field defaults to `system`, preserves
all other appearance fields on normalization, and uses the existing validated
settings update and persistence path. No database migration or history rewrite
is required. Renderer snapshots subscribe through the existing settings hook;
no second timestamp/settings store or additional broadcast is introduced.

## Qualification

Cover legacy/default normalization, invalid format refusal on writes, unrelated
preference preservation, real settings file reload, explicit midnight/noon and
locale behavior, invalid historical instants, semantic rendered timestamp labels,
and a renderer reload using the persisted preference. Report focused fixtures
separately from real Electron and remote Host acceptance.

## Provenance boundary

Optional `recordedAt` and `recordedEndedAt` wire fields distinguish displayable
facts from legacy ordering clocks. Live projections copy the persisted event
instant. Transcript hydration copies only an original message creation instant,
using internal hydration metadata; missing source instants stay absent. Rebuilt
turn completion is inferred by existing hydration and is therefore omitted from
this display. Existing `createdAt`, `endedAt`, ordering and duration calculations
are unchanged. Old Host snapshots lacking these fields show no timestamp rather
than claiming that a synthetic clock was recorded.
