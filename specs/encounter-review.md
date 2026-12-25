# Clinician-reviewed encounter feedback

Parity row 1535 (specs/openai-announcement-parity-2025-2026.md, "Row1535"). A clinician explicitly
selects one encounter and some of its notes from a FHIR R4 server they name, chooses a guideline file
from the project and a checkpoint, and Orvlet checks the selected record against the guideline's
rules. The result is an **advisory review**: cited findings with visible uncertainty, which the
clinician acknowledges, corrects or dismisses. Orvlet never diagnoses, prescribes, orders treatment
or writes to the record; the connector can only send HTTP `GET`.

The synthetic tests below establish interface behavior only. A real clinical-record connection
(an authorized EHR endpoint, its authorization model and data agreements) and a qualified clinician's
evaluation on separately authorized held-out cases are distinct owner gates. Terminology access
(UMLS or similar) grants neither clinical accreditation nor evidence of patient benefit.

## Ownership

- **Owner**: `IEncounterReviewService` (`packages/services/src/encounter-review/`) on the Local Host
  of the window. Connectors belong to the Host: `{dataRoot}/encounter-review/connectors.json`.
  Reviews belong to a local project, keyed by `workspaceIdentity?.trim() || workspacePath`; a remote
  identity is refused ("Encounter reviews belong to a project on this Mac."). Each review is one file,
  `{dataRoot}/encounter-review/review-<16 hex>.json`, private (0600), written atomically under its
  lock. Another project's key reads "There is no such encounter review in this project." A damaged
  file is preserved and counted, never rewritten.
- **Pure rules** (guideline format, unit conversion, timing window, the review engine and the overall
  outcome) live in `@orvlet/shared/encounter-review`; the service adds the connector, files and run
  lifecycle.
- **UI**: task menu → Advanced → **Encounter review…** (local projects). The dialog asks the service
  through the workspace services hook; it holds no review state of its own beyond form input. Order:
  add or pick a connector, type the patient and encounter ids, **Load encounter** (notes listed
  without bodies, excluded resources named), tick the notes to review, type the guideline path and
  **Read guideline** (`describeGuideline`: id, version, citation, checkpoints with their rule counts),
  pick a checkpoint, **Review selected notes**. **Revoke access** disables the connector.
- Limits: 10 connectors, 200 reviews per project, 20 selected notes per review, 200 observations per
  encounter, a 2 MiB guideline file, 8 MiB per FHIR response, 5 search pages.

## Connector (read-only FHIR R4)

- A connector is a title and a base URL the user types (`http:` or `https:`, no user name, password,
  query or fragment). No credential is stored or sent; servers that need authorization are an owner
  step (a real connector is not claimed here). It is enabled when added.
- Requests: `GET` only, `Accept: application/fhir+json`, `Cache-Control: no-cache` (a server must
  not answer from an earlier cached search, or a changed record would look unchanged), a 20 s timeout per request, `redirect:
  "error"`, no retries, through the Host network transport (proxy settings apply). With **Work
  offline** on, every connector operation is refused before any request. Bundle `next` links are
  followed only when they stay on the connector's origin and path prefix.
- Reads: `Patient/{id}`, `Encounter/{id}`, `DocumentReference?encounter=Encounter/{id}` and
  `Composition?encounter=Encounter/{id}` (listing uses `_elements` so note bodies are not fetched
  until selected), `DocumentReference/{id}` or `Composition/{id}` for each selected note, and
  `Observation?encounter=Encounter/{id}&code=<rule codes>` restricted to the codes the guideline's
  rules for the checkpoint name (minimal payload). IDs must match the FHIR id syntax.
- **Revision.** Each resource's revision is `meta.versionId` (missing → refused: "The server did not
  report a version for Encounter/e1."). The **encounter revision** is the sorted list of
  `<Type>/<id>/_history/<versionId>` for the encounter, every selected note and every observation
  used, plus the guideline id, version and SHA-256; its key is the SHA-256 of that list.
- **Patient isolation.** The encounter's `subject` must be `Patient/{selected id}`. Every note and
  observation must name the same patient (`subject`) and the same encounter (`context.encounter` /
  `encounter`). A resource that names another patient or encounter is excluded, listed with its
  reason ("names another patient") and never quoted, counted or cited. The stored review keeps only
  the patient reference and display name, the encounter period, the cited excerpts (at most 240
  characters each) and values; full note bodies are not stored.
- **Revocation.** Disabling or removing a connector aborts its running reviews (status `revoked`),
  refuses new reads and decisions ("Access to this record source was revoked."), and every stored
  review of that connector is shown without its excerpts until it is enabled again.

## Guideline file

A JSON file inside the project (relative path, no `..`, symbolic links must resolve inside, at most
2 MiB). Its SHA-256 is recorded with the review.

```json
{
  "format": "orvlet-encounter-guideline/1",
  "id": "synthetic-htn-visit",
  "version": "2026.1",
  "title": "Synthetic hypertension follow-up visit",
  "citation": "Synthetic test guideline, not clinical guidance",
  "sections": [{ "id": "2.1", "title": "Blood pressure", "text": "Record systolic pressure ..." }],
  "checkpoints": [{ "id": "pre-sign", "title": "Before signing", "noteStatuses": ["preliminary"] }],
  "rules": [
    { "id": "sbp-recorded", "kind": "observation-recorded", "section": "2.1", "checkpoints": ["pre-sign"],
      "title": "Systolic pressure recorded", "code": { "system": "http://loinc.org", "code": "8480-6" },
      "display": "Systolic blood pressure", "withinMinutesOfStart": 120 }
  ]
}
```

Rule kinds (all deterministic):

- `observation-recorded`: an observation with the code exists inside the timing window.
- `observation-in-range`: the latest observation in the window, converted to the rule's UCUM `unit`,
  lies within `low`/`high`. `advice` is the guideline's own wording shown with a concern.
- `note-documents`: one of `anyOf` terms appears in the selected notes.
- `note-term-requires`: when one of `whenAnyOf` appears, one of `requireAnyOf` must appear too.

Every rule names an existing section and existing checkpoints; ids are unique; an unknown field or
kind is refused with its path. A checkpoint may restrict the note `docStatus` values it reviews; a
selected note with another status is refused at start ("Checkpoint Before signing reviews
preliminary notes; DocumentReference/n2 is final.").

**Timing window**: from the encounter's `period.start` to `period.end` (or start plus 24 h when it
has no end), narrowed to start plus `withinMinutesOfStart` when given. An encounter without a start
cannot be checked for observation rules (`not-checked`). An observation without an effective time is
not used and is reported as uncertainty.

**Units**: UCUM codes with a small fixed table: `mm[Hg]` (alias `mmHg`), `kg`/`g`/`[lb_av]`
(alias `lb`), `Cel`/`[degF]`, `/min` (aliases `{beats}/min`, `beats/min`), `%`, `mg/dL`, `mmol/L`
(no conversion between mass and molar concentrations). An observation whose unit cannot be converted
makes the rule `not-checked` with that reason.

## Findings and the overall outcome

Each rule that runs at the checkpoint yields one finding: `concern`, `met`, `not-applicable` or
`not-checked`, with the message, the guideline citation (id, version, section id, title and an
excerpt of the section text), the evidence (each resource cited as `<Type>/<id>/_history/<v>` with
its value, unit and time, or a note excerpt), and an uncertainty level (`low`, `moderate`, `high`)
with reasons: the value is within 5 % of a threshold, readings in the window disagree, the observation
is not `final`/`amended`, a note term matched only by wording, a nearby negation ("no", "denies",
"not"), a note was not selected or had no inline text.

The overall outcome is `concerns` (any concern), `incomplete` (any `not-checked`, or no rule ran),
or `no-concerns-found`. A review that failed, was cancelled, was revoked or is quarantined has no
outcome. **No state is ever shown as a green or "safe" result**: `no-concerns-found` is neutral text
("No concerns found by N checks. This is advisory and is not a safety assessment."), and missing or
failed checks are always listed.

## Run lifecycle and quarantine

```text
startReview ─ admission (offline, connector enabled, no run for this encounter, notes selected)
  └─ running ─ read patient, encounter, notes, observations (AbortSignal)
       ├─ cancelled (cancelReview)      ├─ revoked (connector disabled)    ├─ failed (unreachable, invalid)
       └─ re-read versions ─ changed → complete + quarantine "concurrent-edit"
                            └─ same → complete; same revision + guideline + checkpoint as an
                                      earlier unquarantined review → quarantine "duplicate"
```

- `startReview` returns the review id at once; the run continues on the Host. `getReview` with
  `waitMs` (at most 30 s) waits for a running review to settle. One run per connector, patient and
  encounter at a time; a second start is refused ("A review of this encounter is already running.").
  The slot is reserved synchronously after the check, so simultaneous starts admit exactly one. A
  file left `running` by an earlier Host process is recorded as `failed` ("The review was interrupted
  before it finished.") the next time it is read, and the old run can no longer complete it.
- `checkRevision` re-reads the versions. A changed encounter, note or observation set, or a changed
  guideline file, quarantines the review as `stale` (or `guideline-changed`) with what changed. An
  unreachable server records `unreachable` and changes nothing.
- A quarantined review is history only: its findings are shown under "Quarantined" with the reason
  and cannot be acknowledged, corrected or dismissed.

## Clinician decisions

`decideFinding` records `acknowledge`, `correct` (required correction text, at most 1,000
characters: what the clinician says is right instead) or `dismiss` (required reason) for one finding.
The request carries the revision key the clinician saw. The Host refuses it when the key differs from
the review's revision, when the review is not complete or is quarantined, or when the connector is
disabled; it then re-reads the current versions from the server and refuses when they changed (the
review becomes `stale`) or cannot be confirmed ("Could not confirm the encounter revision; the
decision was not recorded."). Decisions are appended with the finding id, the revision key and time;
a later decision on the same finding supersedes the earlier one in the view, and the history is kept.
Nothing is written to the record server.

## Acceptance

- `packages/shared/test/encounter-review.row1535.test.ts`: guideline validation, units, timing,
  every rule kind and outcome, uncertainty reasons, isolation of foreign resources, never-green outcome.
- `packages/services/test/encounterReview.row1535.test.ts`: the service against an in-process
  read-only FHIR stub: GET-only connector, project isolation, offline, revocation, cancellation,
  concurrent and duplicate runs, stale decisions, damaged files.
- `packages/ui/test/encounterReviewDialog.row1535.test.tsx`: the dialog driving the real service
  against the stub: selection with the foreign note excluded, checkpoint review, a cited concern,
  acknowledgment, and the quarantine banner after the note changes.
- `packages/services/test/encounterReview.hapi.row1535.test.ts` with
  `scripts/verify-encounter-review-hapi.mjs`: a containerised HAPI FHIR R4 server
  (`hapiproject/hapi:v8.4.0-2`, published on 127.0.0.1 only, removed afterwards) loaded with
  hand-written synthetic transaction bundles for three patients. Covers revision change (a `PUT` of a
  new note version by the test harness quarantines the old findings as stale and refuses their
  decisions), cross-patient isolation, cancellation, revocation mid-review and offline failure with
  the server stopped.
