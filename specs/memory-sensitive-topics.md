# Sensitive topics and personal identifiers in memory

Row 1765. Extends `specs/agent-memory.md` and `specs/memory-review-corrections.md` (rows 38, 1511).
Everything stays local: the rules run in the CLI file memory store, the setting lives in the
project's `.memory-state.json`, and nothing is sent anywhere.

## What is protected

- **Sensitive categories** (`memory-sensitive.ts`, shared by the store and Settings): `health`,
  `religion`, `politics`, `sexuality` (sexual orientation or gender identity), `ethnicity` (race,
  ethnicity, immigration status), `union` (union membership) and `criminal` (criminal history).
  A memory is sensitive when English text rules find one of these, or when the writer declares it
  (`sensitive: [...]` on `MemoryRetain` and on `MemoryEdit update`). The rules are heuristics: they
  do not catch every phrasing and can flag an unrelated sentence; a flagged memory can be kept
  from Settings.
- **Personal identifiers**: government ID numbers (US SSN, UK National Insurance number, Canadian
  SIN with a valid checksum, and numbers written after a label such as passport, driver's licence,
  tax ID or national ID) and financial account numbers (card numbers that pass the Luhn checksum,
  IBANs that pass the mod-97 check, and bank account, routing or sort-code numbers written after a
  label). These are **never saved**, whatever the setting.

## The setting

"Include sensitive topics" (Settings > Memory > Review memories, per project) is **off by default**.
The state file stores `includeSensitive` and `sensitiveNotices`.

- **Off**: `MemoryRetain`, `MemoryEdit update`, a user edit in Settings and an import refuse a
  sensitive memory with a `MemoryStoreError` that names the categories and tells the model not to
  retry; nothing is written. The automatic memory extraction prompt says the same.
- **On**: a sensitive memory is saved with `metadata.sensitive` listing its categories, and a
  **notice** is added for it (one per memory; the latest wins; at most 200). The tool result tells
  the model the memory is sensitive and listed in Settings.
- Settings lists the unreviewed notices ("Saved “asthma” about a sensitive topic (health)") with
  **Keep** (marks the notice reviewed), **Keep all** and **Delete** (the normal permanent deletion).
  Every memory row also carries its sensitive categories in the review (saved flag, or found by the
  rules now, so a memory saved before this setting existed is labelled too).
- **Turning it off** asks for confirmation, then removes every sensitive memory (flagged, or found
  sensitive by the rules now, in the memory folder and in the archive) like a user deletion: files,
  archived copies, index lines, cached vectors, merged sections and undo records go, and the
  notices are cleared. The `deleted` fingerprints that deletion writes are dropped again so the
  topic can be saved later if the setting is turned back on. Turning it on needs no confirmation.
- Government ID numbers and financial account numbers stay refused with the setting on; the
  Settings text says so.

## Protocol

`memory/review` returns `includeSensitive`, `sensitiveNotices` (unreviewed) and, per memory,
`sensitive`. `memory/revise` takes `setIncludeSensitive {enabled}` and `reviewSensitive {ids | "all"}`.
Older agents omit the new fields; the Host schema defaults them to off and empty.

## Verification

- `apps/orvlet-cli/packages/core/test/memory-sensitive-and-import.test.ts`: the rules, the
  identifiers (including no false positive on ordinary numbers), the refusal by default, the saved
  flag and the notice with the setting on, reviewing a notice, refusal of IDs with the setting on,
  and turning it off removing flagged and unflagged sensitive memories and index lines.
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-sensitive-and-import.test.ts`: through the
  real protocol agent with a scripted model: the model's sensitive save is refused with its reason,
  saved after Settings turns the switch on, listed for review, an SSN is refused, and turning the
  switch off removes the memory.
- `packages/ui/test/memorySensitiveImportPanel.test.ts`: the switch, notices, Keep, Delete, and the
  confirmation before removal.
