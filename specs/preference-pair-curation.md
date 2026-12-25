# Reviewed preference-pair curation

## Scope and ownership

Train → New fine-tune offers a dedicated local pair editor via Author preference
pairs. Switching between source-file preparation and pair authoring clears the
selected prepared dataset and unmounts the previous editor, fencing pending results. The user authors a
prompt, chosen answer and rejected answer, can explicitly swap the answers, and
previews the complete pairs before acknowledging that these are reviewed human
labels. Any edit, removal, addition, inversion or rights change invalidates review.
Explicit pasted JSONL import accepts up to 128 prompt/chosen/rejected records
within 1 MiB. Only those exact text fields and optional validated Orvlet export
metadata are accepted. Imported metadata never grants rights or supplies review:
the existing declaration remains user-controlled, imported pairs replace the draft
only after complete validation, and preview/acknowledgement/saved selection clear.
Invalid or oversized imports leave the previous draft intact.

Empty fields and answers identical after Unicode NFC normalization and trimming
are refused. No confidence score selects an answer. This flow never reads session
transcripts or downloads labels.

A declaration covers all authored pairs: owned material or an explicit license,
source/reference and reviewer. Licensed material requires the license text/name.
This is a user attestation, not license certification or an inferred permission.
Sources with different rights can be authored as separate datasets.

Main's existing training owner persists immutable snapshots under its training
preparation root. The renderer reaches it only through the existing validated
`trainAndExport` platform contract. A snapshot records the authored pairs, rights,
review acknowledgement, creation time and SHA-256 of the exact exported JSONL.
Each JSONL row contains prompt/chosen/rejected plus inert provenance metadata;
only the mapped three text fields become training input. A separate manifest hash
binds the snapshot. Neither hash proves label correctness or legal rights.

## Save, reload, export and preparation

Saves are serialized within the existing Main curation store so concurrent requests
cannot exceed the snapshot limit; a refused save does not poison later requests.
Save requires explicit review and creates a new UUID snapshot with exclusive
private file writes and atomic directory publication. Existing snapshots are never
rewritten. Loading a snapshot creates an editable draft requiring fresh review
before another save. There is no transcript import or automatic background save.
Bound snapshots to 128 pairs and 1 MiB serialized data, fields to 32,768 characters,
and local storage to 100 snapshots. Limit or corruption errors are visible; never
silently truncate, replace or delete existing work. The curation root, snapshot directories and files may
not redirect through symbolic links; changed or malformed persisted content refuses.

Export is an explicit Save dialog for the verified JSONL; the original retained
snapshot is unchanged. Save does not start training. Preparing requires a second
explicit action that verifies the selected snapshot ID/hash, then invokes the
existing dataset-assembly review with preference column mapping and deterministic
80/10/10 input-group splitting. The user sees counts, issues and source hash and
explicitly prepares the error-free assembly. The normal immutable prepared dataset
and DPO/SFT method gates remain authoritative. Small or leaking assemblies refuse;
there is no implicit dropping or independent test-set reuse.

Pending renderer work is fenced by draft generation and component lifetime. A
stale save/reload/review response cannot replace a newer draft or select a training
dataset. Changes invalidate the parent job's prepared selection. Cancellation of
UI work does not delete a snapshot already explicitly saved by Main.

## Qualification

Require real filesystem save/recreate/reload/hash and tamper refusal, mapping and
prepared-split integration, plus rendered edit/invert/review/save/refusal tests.
Qualification of this authoring workflow is separate from model quality, licensed
source verification and real DPO worker training. No external source code is copied.
