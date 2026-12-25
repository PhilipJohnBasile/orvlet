# Optional self-declared age band with visible correction (row 1530)

## Goal

Let the user optionally declare an age band that is stored only on this Mac, shown wherever it
affects behavior with its declared (not verified) status and its uncertainty, correctable or
removable at any time. There is no external identity provider, no document upload and no
biometric or behavioral estimation: the only "estimate" is the user's own coarse band, and every
surface states `self-declared, not verified`. The feature is off by default: with no declaration
the state is the named state `unset`, never an inferred band.

## Behavior

- Bands are `under-13`, `13-15`, `16-17` and `18-or-over` (`@orvlet/shared/age-band`). The file
  (`~/.orvlet/cli/age-band.json`, `@orvlet/shared/age-band-node`) holds at most one declaration:
  the band, when it was declared, and the fixed source `self-declared`. No other personal data
  (no birth date, no name) is stored.
- Declaring, correcting and deleting work offline and take effect on the next read; every read
  re-reads the file (no cache), so a change applies across processes and across restart. Deleting
  removes the declaration and therefore every gating effect derived from it.
- `ageBandView` is the one view model every surface renders: the band label (or "Not set"), the
  status copy `self-declared, not verified`, the uncertainty note ("An age band is a coarse
  estimate that only you set…"), and whether Correct and Remove are offered. A surface must not
  show the band without the status copy.
- One named gate consumer ships with the row: `evaluateAgeSensitiveGate(file, minimumBand)`
  returns `allowed`, `blocked` or `unset`. `unset` is its own decision — callers that gate an
  age-sensitive feature treat it as "not declared" and must never substitute an inferred band.
  The decision carries the same status copy so the reason can be shown verbatim.
- Nothing in the flow makes a network request, captures a document or reads a biometric: the
  module is pure plus one local file. Any future sensor- or provider-based estimation is out of
  scope for this row and would need its own spec and consent design.
- Settings-page wiring renders `ageBandView` with Declare / Correct / Remove actions bound to the
  node store through the owning Host. The shared module, the node store, the view model and the
  gate are this row's deliverable; the Settings surface consumes them without new state of its own.

## Verification

- `tests/age-band.row1530.test.ts`: strict file validation (unknown band/source refused),
  declare → correct → delete transitions, restart persistence through the node store in a
  temporary home, the `unset` gate decision with no declaration, allowed/blocked decisions at the
  band boundary, deletion removing the gating effect, and the view model always carrying
  `self-declared, not verified`. The flow runs fully offline; the test makes no network call.

## Product wiring (2026-10-18)

The Host owns the file through the system service: `createAgeBandAccess` (`packages/services/src/system/ageBandSettings.ts`) exposes `getAgeBand` (fresh `ageBandView` on every read), `declareAgeBand`, `removeAgeBand` and `getAgeGate` — the named gate consumer, `evaluateAgeSensitiveGate` over a fresh read. Settings → Privacy & network → Age band (`AgeBandSettingsGroup`, `useAgeBand` hook) renders the view model verbatim, including `self-declared, not verified` and the uncertainty copy, with Declare / Correct / Remove actions. Older hosts without the methods simply do not show the group.

- `tests/wave3-wiring-a.row1530-1536-1454.test.ts`: declares, corrects, gates and deletes through `createSystemService` in a temporary home, proving the wired path (not just the module).
