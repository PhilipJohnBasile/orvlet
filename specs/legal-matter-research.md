# Matter-scoped legal research over public-domain authorities (row 1487, re-scoped)

## Goal

Legal research and drafting kept inside one local matter, over authorities that are public domain
and free to use (the United States Code in USLM XML from the Office of the Law Revision Counsel,
court opinions from the Caselaw Access Project and opinions saved from CourtListener) and over
the user's own documents. Orvlet holds no licensed legal database and no account; the original
row's "licensed authorities" become public-domain ones the user imports. Every assertion in a draft
cites an exact stored passage, and every draft stays a draft for human review: nothing is filed,
sent or signed.

## Surface and storage

- `orvlet legal` (`apps/orvlet-cli/packages/cli/src/legal-command.ts`, engine in `src/legal/`).
- Store: `~/.orvlet/cli/legal/matters/<matter id>/` (0700) with `matter.json` (0600, atomic): the
  matter, its sources and passages, its playbook and its drafts. A matter never reads another
  matter's sources; `matter delete <id> --yes` removes the directory.

## Sources and passages

`import <matter> <file> [--kind uslm|cap|courtlistener|document] [--jurisdiction J] [--court C]
[--date YYYY-MM-DD] [--title T]` (the kind is detected when omitted; at most 32 MiB). Each source
records its kind, title, citation, jurisdiction, court, date, licence note, file SHA-256 and size.

- **USLM** (`<uscDoc>`): one passage per section chapeau, subsection, paragraph, subparagraph,
  clause and continuation, cited by pinpoint from the USLM identifier (`/us/usc/t17/s107/1` →
  `17 U.S.C. § 107(1)`). Notes and source credits are not passages. Jurisdiction `United States`,
  court `Statute`, date from `dcterms:created`. Licence: works of the U.S. Government are not
  subject to copyright (17 U.S.C. § 105).
- **Caselaw Access Project case JSON**: one passage per paragraph of each opinion, cited as
  `<official cite>, <opinion type> opinion (<author>) ¶<n>`; jurisdiction, court and decision date
  from the file. Head matter and syllabus are passages of kind `headnote` and are never counted as
  the court's holding.
- **CourtListener opinion JSON** (as saved from its API or website): the `plain_text` (or the text
  of `html_with_citations`) split into paragraphs; `--court` and `--date` are required when the
  file does not carry them.
- **User documents** (`.txt`, `.md`, `.html`): paragraphs cited as `<title> ¶<n>`; kind `document`,
  jurisdiction and court empty. A document is the subject of a review or redline, not an authority.

## Search with filters

`search <matter> "query" [--jurisdiction J] [--court C] [--from D] [--to D] [--kind
statute|case|document] [--limit N]` ranks passages by term overlap (BM25) and prints each passage's
id, citation, pinpoint and exact text. Filters apply before ranking: the jurisdiction filter to
every passage, the court and date filters to court opinions only (a statute has no court, and its
date is the currency of the release, not a decision date). `passage <matter> <id>`
prints one passage verbatim.

## Playbook

`playbook set <matter> <playbook.json>` stores the user's rules: `{ rules: [{ id, title,
instruction, find?, replaceWith? }] }`. A rule with `find` (a literal phrase) and `replaceWith` is
applied deterministically by `redline`; every rule's instruction is given to the model when
drafting.

## Drafts

- `draft <matter> --question Q --model provider/model [--document <source id>] [filters]` selects up
  to 14 passages that pass the filters (ranked against the question; for a document also its
  paragraphs) and sends them, the playbook and the question in one request through the ordinary
  provider adapter. The model returns JSON: memo sections of paragraphs, each with citations
  `{ passage, quote }`, and, for a document, proposed edits `{ find, replace, rule, citations }`.
- **Verification from the stored text.** A citation resolves only when the passage is in this
  matter, passes the draft's filters, is not a headnote and the quote (at least 12 characters;
  whitespace, case and quotation marks folded) occurs in it. A paragraph without a citation or with
  any unresolved citation is withheld with its reason. An edit resolves only when `find` occurs in
  the document, `rule` names a playbook rule and its citations resolve.
- The draft is stored with each section `unreviewed`. `review <matter> <draft> --section n
  --approve|--reject` records the human decision. `export <matter> <draft> --out memo.md` refuses
  while any kept section is unreviewed, then writes the approved sections with full citations, the
  withheld items and the statement "Draft prepared for attorney review. Not legal advice. Nothing
  was filed or sent." `redline <matter> <draft> --out redline.md` writes the document with the
  playbook's deterministic replacements and the approved edits as ~~deleted~~ / **inserted** text,
  each with its rule and citations; the original document file is never modified.

## Non-goals

Licensed databases, citators (good-law status), filing or e-service, court rules engines,
conflict checks, client accounts, sending drafts.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/legal-command.row1487.test.ts`): a matter with
  the real OLRC USLM Title 17, two Supreme Court opinions and a Ninth Circuit opinion from the
  Caselaw Access Project and a user document; pinpoints; jurisdiction, court and date filters;
  matter isolation; a scripted model draft with a verified quote, a fabricated quote withheld, a
  citation outside the filters withheld; export refused while unreviewed and allowed after review;
  redline with a playbook replacement and an approved edit, original unchanged.
- Real local model (`scripts/verify-rescope-domain-real-model.mjs --row 1487`): the same matter,
  a real GGUF draft; every kept paragraph's citations resolve.
