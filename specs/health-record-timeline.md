# Local health-record timeline (row 1484, re-scoped)

## Goal

A separate, private health workspace on this Mac built only from export files the user already has:
an Apple Health `export.xml`, FHIR R4 JSON (a Bundle or a single resource, including the
`clinical-records/*.json` files inside an Apple Health export) and C-CDA XML documents. Orvlet does
not connect to a patient portal, an EHR or any account, and does not claim authorized EHR access.
The original row asked for "authorized health records"; the local-first form keeps the value (one
correctable timeline with provenance, permission and deletion) over records the user exported
themselves.

## Surface and storage

- `orvlet health` (`apps/orvlet-cli/packages/cli/src/health-command.ts`, engine in `src/health/`).
- Store: `~/.orvlet/cli/health/workspace.json`, directory mode 0700, file mode 0600, atomic rename.
  `HOME` selects the profile. The store is separate from chats, memory and task data; no other
  Orvlet component reads it.
- A source file is read once at import (regular file, at most 2 GiB for `export.xml` streamed with
  a SAX parser, at most 32 MiB for FHIR and C-CDA). It is never watched or copied.

## Rules

1. **Provenance.** Each import records a source (`id`, kind `apple-health` | `fhir` | `ccda`, file
   name, absolute path, SHA-256, byte size, time). Each entry keeps its `sourceId` and a locator:
   Apple `Record[<n>] <type>` / `Workout[<n>]`, FHIR `<resourceType>/<id>` with
   `component[<i>]` for a component, C-CDA `section[<templateId>]/entry[<n>]/<element>[<m>]`.
   Importing a file whose SHA-256 is already a source is refused ("already imported"). `sources`
   re-hashes each path: `ok`, `changed` or `missing`.
2. **Entries.** Category (`vital`, `lab`, `activity`, `condition`, `medication`, `immunization`,
   `allergy`, `procedure`, `encounter`, `other`), code (`system`, `code`, `display`), numeric value
   or text value, unit, effective date-time (ISO 8601, or a date when the source has only a date),
   optional end and status. Apple HealthKit quantity types with a LOINC equivalent (heart rate,
   body mass, height, steps, blood pressure, temperature, oxygen saturation, respiratory rate) are
   coded in LOINC so they line up with clinical records; other types keep `HealthKit` codes.
   Unsupported records are counted per reason, never silently dropped. A `Patient` resource is not
   a timeline entry.
3. **One timeline, duplicates merged across sources.** Two entries from *different* sources are one
   timeline item when category, code, unit-normalised value (relative difference ≤ 0.1 %, after
   in→cm and lb→kg) and time agree (the same minute when both have a time, else the same date).
   Entries of one source never merge with each other. An item lists every provenance.
4. **Corrections beside the original.** `correct <item> --field value|unit|effective|display --to X
   --reason R` appends `{field, from, to, reason, at}`; the timeline shows the corrected value and
   marks it corrected; the source entries are never rewritten. `revert <item> --field F` appends a
   revert record. `exclude <item> --reason R` hides an item (for example "not my record") from the
   timeline and from every chat context; `include` reverses it. History is kept and shown by `show`.
   When a source of a merged item is deleted, the item's corrections move to its surviving entry.
5. **Explicit per-chat permission.** A chat (an Orvlet task id) can read health records only through
   an active grant: `grant <task> [--category c]...` (no category = all), `revoke <task>`, `grants`.
   `context --task T` prints the granted, non-excluded, corrected items with their ids and
   provenance; without an active grant it exits 3 and prints nothing else. Every successful read is
   appended to an access log (task, time, item count) shown by `grants`.
6. **Asking a model.** `ask --task T --model provider/model "question"` refuses with exit 3 before
   any model request when the chat has no active grant. With a grant it sends exactly the `context`
   text and the question in one request through the ordinary provider adapter (the user's configured
   provider; Work offline applies), requires a JSON answer with item-id citations, and reports a
   citation to an item outside the granted context as `unresolved` instead of showing it as support.
   Nothing about the answer is stored in the workspace other than the access-log line.
7. **Deletion.** `delete-source <id>` removes the source, its entries and the corrections that only
   it supported, and rewrites the store; its values no longer appear in the store file. `delete-all
   --yes` removes the store file. Grants are never reused for a deleted record.

## Non-goals

Portal or EHR connection, SMART on FHIR authorization, clinical decision support, diagnosis,
medication advice, background sync, sharing with other people.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/health-command.row1484.test.ts`, isolated HOME,
  scripted loopback model): import an Apple Health export, CC0 HL7 FHIR R4 examples and the CC0 HL7
  C-CDA CCD example; provenance and locators; repeated import refused; cross-source merge with both
  provenances; correction, revert, exclusion; `context` and `ask` refused without a grant with zero
  model requests; grant by category; unresolved citation flagged; revoke; source deletion moving
  corrections and removing values from the store bytes; `delete-all`.
- Real local model (`scripts/verify-rescope-domain-real-model.mjs --row 1484`): llama-server on
  127.0.0.1 with a small GGUF; the grant-refusal sends nothing; a granted ask answers with resolved
  citations.
