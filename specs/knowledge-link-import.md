# Knowledge link import (row 2380)

`importKnowledgeLinks` (`packages/services/src/knowledge/knowledgeLinkImport.ts`) imports a list of user-supplied
http(s) links into a knowledge collection folder. HTML becomes a Markdown text file; a PDF or a supported file
(txt, md, csv, json, docx, xlsx, pptx) is saved as the file itself so the existing indexer and `knowledgePdf` read it.
Each link returns its own `saved` (kind, path, bytes) or `failed` (reason) result; one failure never stops the rest and
repeated links are imported once.

Safety: only http/https; no embedded credentials; redirects handled manually (max 5) and every hop re-validated;
loopback, private, link-local, carrier-grade NAT and multicast addresses are refused after DNS resolution unless a
caller passes `allowPrivateHosts` (tests only); no cookies; 25 MB cap and 30 s timeout per link; a link that claims PDF
but lacks the `%PDF-` header is rejected. Import runs only when the user starts it.

## In the app (row 2380)
`IKnowledgeService.importLinks({ id, urls })` (Host side `knowledgeLinkImportRequest.ts`) takes up to 50 links, fetches them over the
Host's network transport into `links/<collection id>` beside the collections file, adds that folder as one source of the collection
(once) when anything was saved, and starts indexing. Settings → Knowledge → a collection → **Import links…** opens a dialog: one link
per line (blank lines and repeats dropped, `knowledgeLinkImportModel.ts`), **Import** runs it only on click, and the dialog lists every
link with "Saved as Web page / PDF / File (size)" or "Failed: reason" and a "N saved, M failed" summary. Nothing is fetched until Import.

## Executed
- `pnpm exec tsx --test tests/knowledge-link-import.row2380.test.ts` -> 3 pass (real loopback HTTP server).
- Real network run (receipts/p8-blocked-20261030/row2380/real-network-run.json): a public HTML page and a public PDF saved,
  a 404 and a localhost link reported as failed with reasons.
- `packages/services/test/knowledgeLinkImportRequest.row2380.test.ts` -> 3 pass (validation, per-link results, source added once).
- `packages/ui/test/knowledgeLinkImportModel.row2380.test.ts` -> 2 pass.
- Real app: `tests/fixtures/knowledge-link-import-real-app.row2380.mjs` (public page and PDF, a 404 and a local link).
- Real app re-run (2026-11-03): the source build now carries the PDF text helper
  (`packages/desktop/resources/pdf-text/orvlet-pdf-text`, built by `prepare:pdf-text` and resolved
  from the app path when unpackaged). The fixture now asserts the saved PDF indexes through it
  (2 files · 1 PDF page, nothing skipped) and that Test search retrieves the PDF's text
  ("Dummy PDF file", page 1). Receipt: `docs/parity-workstreams/receipts/row2380-20261103-r2/`.
## Not run
- Indexing the saved PDF through the bundled helper in a packaged app (the 2026-11-03 proof is
  source Electron resolving the same bundled helper binary).
