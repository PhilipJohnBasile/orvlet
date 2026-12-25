# Consented guardian and learner profiles (row 1513)

Local-first equivalent of the comparator's parental controls. Orvlet has no accounts, verifies no
identity and infers no age: a person who uses this Mac chooses to be a learner and names a guardian,
and the guardian accepts from their own device. Orvlet offers no human safety review or emergency
contact; it has no such service.

## Ownership

- **Owner**: `IGuardianService` (channel `guardian`, `packages/services/src/guardian/`) on the
  learner's Local Host: one private file `{dataRoot}/guardian/guardian.json` (atomic, under its lock).
  A damaged file fails closed: no run is admitted until it is repaired; it is never overwritten.
- **Pure rules**: `packages/shared/src/guardian-policy.ts`.
- **Guardian**: acts only through the LAN member relay (specs/lan-member-relay.md) as the one
  reference `guardian:<link id>`; a reference of an earlier link is refused.
- **UI**: command palette → **Guardian link…** (`GuardianLinkDialog`) on the learner's Mac; the
  guardian uses the relay's member page or any pinned client.

## Consent

1. The learner creates the link: their name, the guardian's name and whether the guardian is told
   when the link ends (`notify` or `silent`; fixed for the link and shown to both). The dialog lists
   what a guardian can change and what a guardian never sees (conversations, memory contents, files,
   usage). Status `invited`; **no control applies yet**.
2. The learner starts listening and creates the invitation; the guardian joins with the single-use
   code, sees the same scope and accepts (`POST accept`). Status `linked`; controls apply.

## Controls

`voice` (allowed/off), `memory` (allowed/off), `images` (allowed/off), `study` (optional/required)
and quiet hours (`HH:MM`–`HH:MM`, local time, overnight spans wrap). The guardian changes them with
`POST policy {expectedRevision, controls, quietHours}`; a change built on an older revision is refused
(409), so no update is lost. `POST policy/undo {expectedRevision}` restores the previous policy as a new
revision. The learner sees the policy in plain words and a history of every change; the learner has no
control that changes it (the only learner action is ending the link).

## Enforcement

- Run admission (specs/role-budget-administration.md, "Run admission"): for every run the agent's
  CommandInbox asks the Local Host, which applies the active policy first: quiet hours reject
  (`policy.quietHours`) and make every admitted run start-now-only, so queued messages cannot run into
  quiet hours; Study required rejects a task whose effective output style is not Study
  (`policy.studyRequired`); memory off adds the private-memory tools to the turn's disallow list and the
  agent refuses the run while the task's memory is on (`policy.memoryOn`); images off disallows
  `GenerateImage`.
- Voice input and read aloud are window features: while voice is off the window hides the Dictate
  button and Read aloud (`useGuardianVoiceOff`).

## Ending the link

- Learner: **End the guardian link**. Controls stop at once. With `notify` the guardian's long poll is
  woken and their next view shows the notice (delivery `pending` → `delivered`, visible to the
  learner); their access ends when they leave. With `silent` the guardian's token is revoked at once
  and nothing is queued for them (`learnerOnly`).
- Guardian: `POST unlink`; controls stop, the learner sees who ended it, the guardian's access ends.

## Restart

Link and policy are on disk; the listener is not. After a restart the learner listens again and
creates a reconnect code for the same link; the guardian rejoins without a new consent.

## Verification

`tests/guardian-learner-profiles-row1513.test.ts` (8): consent order and single-use codes, scoped
controls reaching run admission, quiet hours across midnight, Study required, stale-revision refusal
and undo, bypass attempts (wrong code, forged token, earlier link reference, no learner-side control),
notifying and silent unlinks, guardian unlink and restart reconnection, and the agent CommandInbox
refusing a quiet-hours run inside its admission gate. Not run: the Electron dialog, hidden voice
controls in the app, a real model turn with tools removed, a two-Mac LAN run.
