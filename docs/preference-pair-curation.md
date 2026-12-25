# Author and review preference pairs

Open **Train → New fine-tune → Author preference pairs**. Enter a prompt, a chosen
answer and a rejected answer. Use the explicit swap action to invert the labels.
The editor does not infer which answer is better or read task transcripts.

## Import and review

You can paste JSONL containing `prompt`, `chosen` and `rejected` text fields, up to
128 records and 1 MiB. Optional validated Orvlet export metadata is inert: importing
it never grants rights or acknowledges review. A valid import replaces the current
draft and clears its preview, review and saved selection; an invalid import leaves
the draft intact. Unknown fields, malformed records and exceeded bounds refuse.

Declare whether you own the material or have an explicit license, and provide its
source/reference and reviewer. Licensed material requires its license text or name.
This is your attestation, not a license check performed by Orvlet. Use separate
saved datasets when sources have different rights.

Preview the complete pairs, then acknowledge your human review. Empty fields and
answers identical after Unicode normalization and trimming refuse. Any edit,
addition, removal, inversion or rights change clears review. No confidence score
selects labels for you.

## Save, reload and export

Saving creates an immutable local snapshot with exact JSONL and manifest hashes.
Existing snapshots are preserved. Reload creates an editable draft that requires
fresh review before saving again. Export uses an explicit Save dialog and does not
change the retained snapshot. Saving never starts training.

Limits are 128 pairs, 1 MiB serialized data, 32,768 characters per field and 100
saved snapshots. Concurrent saves are serialized so the snapshot cap cannot be
exceeded. Limit, corruption, symlink and changed-content errors are visible;
existing work is never silently replaced, truncated or deleted to make room.

## Prepare for DPO

Explicitly prepare the reviewed snapshot through the existing dataset assembly
preview. Its ID and hash are checked, the three text columns are mapped as
preference data, and normalized input groups split deterministically into
80/10/10 training/validation/test ownership. Review the counts, source hash and
issues, then explicitly prepare an error-free assembly. Small or leaking
assemblies refuse; no rows are silently discarded. The normal new-job method
gate requires the compatible preference/DPO choice.

Changing drafts or switching preparation modes clears the selected prepared
dataset. Late save, reload or preview responses cannot select a stale draft.
Cancelling renderer work does not delete a snapshot already explicitly saved.

## Verification scope

The v152 qualification passed 24 focused tests and 19 existing training regressions,
including rendered authoring/import/review, immutable filesystem persistence,
recreation, tampering, serialized capacity admission and the real Main supervisor
preparation contract. It does not establish label quality, legal rights, packaged
Electron acceptance or real DPO model training.

[Behavioral contract](../specs/preference-pair-curation.md)
