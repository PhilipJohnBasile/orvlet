# Agent document text extraction

The caller supplies a local attachment path and receives its adjacent `.txt` path only after publication. A disposable Node process reads DOCX, XLSX, PPTX, ODT, ODS, ODP, RTF, EPUB and IPYNB. The parent owns the deadline and publishes a private temporary file using an atomic no-replace hard link after successful extraction. Failures discard the temporary output and preserve existing data. A pre-existing adjacent file causes publication to fail. No profile migration is required.

Extraction retains Word text boxes (`w:txbxContent`), presentation speaker notes, EPUB spine order including percent-encoded paths, and notebook source and textual output. OOXML package relationships and content types identify parts. Hidden Word runs, slides, sheets, rows, columns, merged-cell non-anchor values and hidden EPUB or OpenDocument elements are excluded. Input, expanded archive bytes, XML depth, output, worker heap and wall time are bounded.

Both desktop builds ship `out/documents/documentExtractionWorker.js` in a self-contained Node
bundle. Resolve it from the output tree even if bundling moves the caller into a shared chunk.
The worker alone supplies the module-local CommonJS loader used by its ZIP reader for Node
built-ins. The Host and renderer do not gain a global loader. Exercise the emitted file in a fresh
process with no workspace dependencies. Start the local Electron helper in Node mode with the same
heap and deadline limits. Pass only process settings needed by that worker.
A missing worker or a failed extraction preserves the attachment and never starts another desktop.
Test through the composer with a disposable profile, a controlled Main file dialog and a loopback
provider. Require the handoff to reach the provider and all originals and previously published files
to remain intact on a repeat send.

## Attachment-to-CLI `.txt` sidecar handoff (row 3294)

- **Owner & public entrypoint**: `packages/services/src/document-extraction/attachmentSidecarHandoff.ts`, re-exported from `@orvlet/services/document-extraction` (`packages/services/src/document-extraction/index.ts`, which also exposes `extractDocumentToSidecar` alongside `extractDocumentSidecar`).
- **Supported extensions**: `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`, `.epub`, `.ipynb` (case-insensitive extension check). Attachments with other extensions, missing local paths, or non-local URIs (`data:`, `http:`, `https:`, `orvlet-artifact://`) are ignored untouched.
- **Immutability & failure semantics**: Each supported local document is extracted through `extractDocumentToSidecar` with a bounded per-document timeout (`1` to `30_000` ms, default `15_000` ms). Original attachment files are opened read-only and never mutated; pre-existing adjacent `<path>.txt` files are never replaced. Any extraction failure, timeout, limit violation, or publication conflict is caught and recorded as a `fallback` descriptor without aborting the prompt send or throwing to the caller.
- **Structured result & CLI handoff formatting**: `prepareAttachmentSidecarHandoff` returns `descriptors` (`extracted` and `fallback` entries), plain-text `handoffLines`, a `[Attached document text sidecars]` `handoffBlock`, and an idempotently augmented `promptContent` readable by both native Orvlet agents and external CLI agents.
- **Host prompt wiring**: `packages/services/src/orvlet-agent/orvletAgentService.ts` runs `prepareAttachmentSidecarHandoff` for local workspaces (never for remote workspace identities whose files live on the remote Host) on prompt submission (`sendPrompt`, V4 `sendText`, and V4 `createSession.firstInput`), appending the sidecar handoff block when at least one sidecar is published while preserving the original attachment list.

- **External CLI projection**. For each of the nine formats, a resolved local file reference becomes a text block with the quoted path. The original user text keeps any Host-published sidecar list. Extraction fallback sends only the original reference alongside the user text. The external turn never reads the file for this projection, inlines document bytes, or infers a sidecar from an adjacent file or a line in the prompt. Unresolved files, URLs and other binary formats do not gain attachment support. Normal image capability checks and tool permissions still apply.

Verification: `packages/services/test/documentExtraction.row3294.test.ts` (worker extraction and limits across all 9 formats) and `packages/services/test/attachmentSidecarHandoff.row3294.test.ts` (real 9-format handoff, prompt augmentation, idempotency, graceful fallback, and original-file immutability).

`tests/fixtures/desktop-sidecar-codex.row3294.mjs` checks the external handoff with an installed Codex app-server confined to a disposable home and loopback Responses endpoint. It exercises the CLI transport without model inference or an account.
