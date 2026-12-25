# Model Lab research library (ledger row 1613)

Status: specified before implementation. Extends `specs/train-and-export.md`,
`specs/training-and-creation-capabilities.md`, `specs/dataset-catalog-v153-row-1418.md` and
`specs/model-library-multi-hub.md`; every rule there (Main owns training state, loopback-only engine,
no telemetry, no hidden network, explicit-only catalog requests, offline refusal before network
construction) still applies. Drift detection and a model/dataset registry are separate ledger rows
and are out of scope here.

## Goal and bounded slice

Settings → Model library gains a **Papers** tab: a local research library for Model Lab. The user can
explicitly add a paper by arXiv ID, by Hugging Face paper URL, by a generic HTTPS URL, or from a local
PDF file. Orvlet stores the bibliographic metadata exactly as fetched or entered, the source URL, the
retrieval date, the license/terms exactly as fetched or entered, the SHA-256 of the stored file when
there is one, and extracted searchable text plus the user's notes. Papers can be listed, searched,
opened, annotated and linked to existing dataset, model, adapter and training-job records.

Two invariants bound the whole slice:

- **Paper text is never training data.** Nothing in this feature feeds a paper's text, abstract or
  notes into dataset preparation, synthetic recipes or a training job. Using paper-derived text for
  training would require the existing explicit dataset review flow on a file the user separately
  created; this feature offers no such handoff.
- **Metadata is never fabricated.** A field is stored only when the fetched source or the user supplied
  it. Missing titles, authors, dates, abstracts and licenses stay absent and are shown as absent;
  Orvlet never guesses an author list, a year or a license from a filename or URL.

## Ownership (one owner)

| State | Owner | Where it lives |
| --- | --- | --- |
| Paper records (immutable bibliographic metadata, source, retrieval date, license, hash, extraction status), notes and links | Main (`ResearchLibraryService`, dispatched by the existing `TrainingSupervisor` on the `trainAndExport` IPC channel) | `{dataRoot}/training/research-library/v1/index.json` |
| Stored paper files and extracted text | Main (same service) | `{dataRoot}/training/research-library/v1/papers/<paperId>/paper.pdf` and `text.txt` |
| The current form selection, search text and expanded paper | Renderer (Papers tab) | component state only |
| Link targets (jobs, adapters, models, dataset downloads) | Their existing owners (Main's job store, adapter records, the Engine's Library list, the dataset catalog) | unchanged; the research library stores only the target's kind, id and a label snapshot |

The renderer reaches the library only through `IPlatformService.trainAndExport` with the validated
request union in `@orvlet/shared/train-and-export` (`researchLibraryV153Row1613.ts`). There is no new
IPC channel, no renderer-owned queue and no second copy of accepted state: every mutation returns
Main's current record.

Bibliographic metadata is **immutable after admission**: no request edits a fetched title, author
list, abstract, date, identifier, source URL, retrieval date or file hash. The mutable surface is
exactly the user's `notes`, the user-entered `license` override (stored separately from a fetched
license so the fetched value is never overwritten), and links. Deleting a paper removes its folder and
record after confirmation; nothing else is deleted automatically.

## Adding a paper: the only network boundary

Network access happens only inside an explicit add request the user submitted from the Papers tab
(**Add and fetch**). Listing, searching, opening, annotating, linking, unlinking and deleting are
local-disk operations and never construct a network client. Opening the Papers tab reads the local
index only. There is no background refresh, no retry loop and no prefetch of a discovered PDF link.

Every remote add follows the dataset catalog's boundary (row 1418):

1. Offline mode (`currentOfflineModeState`) rejects the request before a network client is built.
2. Requests use Orvlet's configured proxy, no-proxy rules and CA setting through the existing
   host API network transport. No cookies, tokens or stored credentials are sent.
3. HTTPS only. Redirects are followed manually (at most 5), each hop re-checked for HTTPS; a
   redirect to any other scheme fails the add. Loopback, link-local and private-address hosts
   (including the literal `localhost`) are refused: a pasted URL must name a public host.
4. Responses are bounded: metadata documents at most 2 MiB, a paper file at most 64 MiB, each
   request at most 30 s. An over-limit or truncated response fails the whole add and stores nothing.
5. Admission is atomic: bytes land in a private temporary file, the SHA-256 is computed, text is
   extracted, and only then are the file, text and index entry published (temporary file + rename,
   serialized index writes, `0o700`/`0o600` like the dataset catalog). A failed add leaves no record
   and no published file.

Source-specific admission:

- **arXiv ID** (`addPaperByArxiv`): the ID is normalized (`YYMM.NNNNN` with an optional `vN`, or an
  old-style `archive/NNNNNNN`); anything else is refused before any request. Main fetches
  `https://export.arxiv.org/api/query?id_list=<id>` (Atom) and stores only the fields the entry
  carries: title, authors, summary, published/updated dates, categories, DOI, journal reference,
  comment, the entry's license link when present, and its PDF link. The PDF is then fetched from that
  entry's own PDF link (which must be an `arxiv.org` HTTPS URL). An entry that does not resolve to the
  requested ID fails the add.
- **Hugging Face paper URL** (`addPaperByUrl` with an `huggingface.co/papers/<arxivId>` URL): the
  arXiv ID is taken from the URL path and admitted exactly as an arXiv add, with the Hugging Face URL
  kept as the entered source URL alongside the canonical arXiv URLs. A Hugging Face papers URL whose
  path carries no arXiv ID is refused with an actionable message instead of scraping a page and
  guessing.
- **Generic HTTPS URL** (`addPaperByUrl`): one fetch of the entered URL only. A PDF response
  (`application/pdf`) is stored as the paper file; its metadata is only what the user entered in the
  form (optional title, license, notes) plus the source URL, retrieval date and hash. An HTML
  response contributes only the scholarly meta tags it actually carries (`citation_title`,
  repeated `citation_author`, `citation_publication_date`/`citation_date`, `citation_doi`,
  `citation_pdf_url`, `description`) and its `<title>`; the searchable text is the page's stripped
  text, bounded. A discovered `citation_pdf_url` is recorded as metadata and is **not** fetched: the
  user adds that PDF URL explicitly if they want the file. Any other content type fails the add.
- **Local PDF** (`addPaperFromFile`): the path comes from the native file picker. Main requires a
  regular, non-symlink `.pdf` file of at most 64 MiB, copies its bytes into the library (the original
  is never moved or modified), hashes the copy, and stores only the metadata the user entered
  (optional title, authors, license, notes) plus the original filename. No network client is built.

Adding a source that is already in the library (same normalized arXiv ID, same entered URL, or same
file SHA-256) returns the existing record without fetching or copying again; the UI says the paper is
already in the library. Identity is computed before any network request for URL adds and after hashing
for file adds.

## Text extraction and search

Extracted text comes from the bundled `orvlet-pdf-text` helper through the existing knowledge
extractor port (`KnowledgePdfExtractor`), injected into Main the same way the Local Host receives it.
It runs only during admission, on the stored copy, with the helper's own time/output bounds. The
stored searchable text is at most 1,000,000 characters (truncation is recorded). Extraction is
best-effort: a missing helper or a failed extraction still admits the paper with
`extraction: { status: "unavailable" | "failed", reason }` and empty text; it never blocks or retries.
For an HTML add the stripped page text is the searchable text (`status: "ok"`, method `html`).

Search (`listPapers` with a query) is a local, case-insensitive substring match over title, authors,
abstract, identifiers, notes and the stored text. It runs in Main over the local index and text
files, returns at most 100 summaries with a short match excerpt, and never touches the network.
Summaries never carry the full text; `getPaper` returns one record with its stored text for the
detail view.

## Links to datasets, models, training jobs and evaluation results

A link is `{ targetKind: "dataset" | "model" | "adapter" | "training-job" | "evaluation", targetId,
label, createdAt }` stored on the paper record; the research library is the single owner of links.
`linkPaper` validates the target against its existing owner at link time (a completed dataset-catalog
download id, a Library model id from the Engine's list, an adapter id, a training job id, or the id of
a Model Lab evaluation record owned by the lifecycle store of rows 1614-1615) and snapshots the owner's
current label (dataset `repoId` + file path, model name, adapter name, job name, or for an evaluation
`<metric> <value> on <evaluation set version> · <artifact>` from `paperEvaluationLinkLabel`). The
Train tab's registry rows show the papers linked to each of their artifact's evaluation results. An unknown target
is refused. Duplicate links to the same target are refused. If a target is later deleted by its own
owner, the link remains with its label snapshot and the Papers tab shows it as no longer present;
the research library never deletes or edits the target.

The link is shown on both sides where current owners permit, without giving the target owners a second
copy of link state:

- The Papers tab shows each paper's links with kind and label.
- `TrainingStateView.researchLinks` carries Main's current reverse index
  (`{ paperId, title, targetKind, targetId }`), and the Train tab's job and adapter rows show their
  linked papers from it. The Library tab's model rows are Engine-owned list state; they show
  "Papers:" chips for `targetKind: "model"` links from the same reverse index, read through the Train
  service's `state` request when the tab mounts and whenever the model list changes
  (`useResearchPaperLinks`, `packages/ui/src/settings/model-library/researchPaperLinks.tsx`), with no
  second link store in the renderer.

Linking never changes training admission: a linked paper does not become a dataset, does not alter a
job, and is not read by any worker.

## Failure semantics

- Invalid arXiv ID, non-HTTPS URL, private/loopback host, unsupported content type, oversized
  response/file, provider HTTP error, unparseable arXiv entry, non-PDF local file, symlink local
  file: the add fails with one actionable English message; nothing is stored; no retry is scheduled.
- Offline mode: remote adds fail before network construction with the offline message; local-file
  adds and every read remain available.
- Index file unreadable or invalid: reads fail closed with an error naming the library state; the
  file is never silently overwritten or reset (same rule as knowledge collections).
- Stored file missing or hash mismatch on `getPaper`: the record is returned with a `fileProblem`
  message instead of the file being silently re-fetched. There is no repair fetch.
- A request from a window that closes mid-add aborts through the existing sender-destroyed signal;
  the atomic admission means an aborted add publishes nothing.

## UI surface (Settings → Model library → Papers)

- An **Add a paper** card with a source choice (arXiv ID / URL / Local PDF), the matching input,
  optional entered title/authors (local/generic), license and notes, and one explicit submit button
  whose label names the fetch for remote sources. The card states that fetching happens only on
  submit and that paper text is never used as training data automatically.
- A search field and the paper list: title (or entered source when untitled), authors, date, source
  kind, retrieval date, license as fetched/entered, short hash, extraction status and link chips.
- An expandable detail per paper: abstract, identifiers and source URL, retrieval date, full hash,
  stored-text excerpt, a notes editor, link controls (target kind + a picker populated from Main's
  current jobs, adapters, dataset downloads and the Library model list already on the page),
  **Open source** (entered/canonical URL via the platform), **Show PDF in Finder** (the stored copy),
  and **Delete** behind a confirmation.
- Mounting or rendering the tab performs no network request; its only mount-time read is the local
  `listPapers` (and, when the detail's link picker opens, Main's local state/list reads).

## Acceptance

Focused tests use fake fetchers and a fake PDF extractor; no test downloads a real paper or dataset.

- Shared: arXiv ID normalization and refusal, source classification (arXiv / Hugging Face papers /
  generic), strict request schemas, and the pure search projection.
- Main service: arXiv Atom fixture admission (metadata stored verbatim, PDF hash, extracted text,
  retrieval date), Hugging Face URL admission by arXiv ID, generic PDF and generic HTML (meta tags
  only, discovered PDF link not fetched), local PDF copy, duplicate adds without a second fetch,
  offline refusal before network construction, redirect/scheme/host refusals, oversized and HTTP
  failures leaving no record, extraction failure still admitting, notes/license-override mutability
  with bibliographic immutability, delete, link validation/deduplication/unlink and dangling-label
  behavior, and restart persistence from the same directory.
- UI: mounting sends no add/fetch request, submitting an arXiv ID sends exactly one add request and
  lists the returned paper, search sends a local list request, link controls send link requests, and
  the never-training-data notice is visible.

Not in this slice: BibTeX import/export, citation graphs,
full-text ranking beyond substring search, drift/registry
rows, and any training handoff.

## Extension: explicit remote search (row 1613, search leg)

The Papers tab gains a **Search papers** card. Search is a second explicit network boundary with
exactly the add boundary's rules (offline refusal before network construction, configured proxy/CA,
HTTPS-only public hosts, manual re-checked redirects, 2 MiB / 30 s bounds, no cookies or
credentials) and three further invariants:

- **Search happens only on submit.** Typing, mounting, rendering or switching the source never
  builds a network client. One submit makes exactly one bounded metadata request to the one source
  the user picked (`arxiv` or `huggingface`); there is no fan-out to both, no paging, no retry.
- **Search stores nothing.** A search returns at most 20 ephemeral candidates (arXiv ID, title,
  authors, abstract, published date, canonical source URL, and the entry's PDF link when stated) and
  writes no record, file or index entry. Adding a candidate is a separate explicit action that goes
  through the existing `addPaperByArxiv` admission unchanged, so dedupe, hashing, extraction and
  immutability rules apply exactly once, at admission.
- **Candidates are never fabricated or completed.** Each candidate keeps only the fields the source
  stated. arXiv candidates come from `GET https://export.arxiv.org/api/query?search_query=all:<q>`
  (Atom entries parsed with the same field extraction as single-paper admission). Hugging Face
  candidates come from `GET https://huggingface.co/api/papers/search?q=<q>`; entries whose `paper.id`
  is not a readable arXiv ID are skipped (Hugging Face papers are admitted through their arXiv
  record, as with URL adds), and AI-generated summaries/keywords in the payload are never stored or
  shown as the paper's abstract — only the paper's own `summary` is used.
- Each candidate is annotated locally with `inLibrary` / `libraryPaperId` by canonical (version-free)
  arXiv ID against the local index, so the UI shows "Already in library" instead of offering a second
  fetch. This annotation is a local read and adds no request.
- An empty or one-character query is refused locally before any network client is built. An
  over-limit response fails the search with an actionable message asking for a narrower query;
  nothing is stored either way.

Acceptance for this leg (fake fetchers only): mounting/typing builds no network client; offline
search is refused before network construction; an arXiv search fixture and a Hugging Face search
fixture each yield candidates with only stated fields; a search stores nothing; adding a candidate
round-trips it into the library and a repeat search then marks it `inLibrary`; a versioned candidate
ID dedupes against the stored canonical ID without a second fetch.
