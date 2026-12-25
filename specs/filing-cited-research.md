# Filing-cited company research from SEC EDGAR (row 1486, re-scoped)

## Goal

Company research whose every figure and claim is traceable to a public SEC filing. Sources are the
free SEC EDGAR APIs, fetched only when the user asks and under the user's own declared identity, and
filing files the user supplies. Orvlet holds no licensed market-data entitlement, no account and no
price feed; the original row's "licensed datasets" become the public filings that underlie them.
Nothing here is investment advice, and nothing places an order.

## Surface and storage

- `orvlet filings` (`apps/orvlet-cli/packages/cli/src/filings-command.ts`, engine in
  `src/filings/`).
- Store: `~/.orvlet/cli/filings/` (0700): `index.json` (companies, filings, saved models, drafts;
  0600, atomic), `documents/<accession>.<ext>` (the stored copy of each filing document) and
  `facts/CIK<10 digits>.json` (company facts as received). Each stored file has its SHA-256 in the
  index; a later read that finds a different hash marks the filing `changed` and refuses to verify
  citations against it.

## Fetching (explicit, attributable, bounded)

- `fetch <ticker|CIK> --user-agent "<name> <email>" [--forms 10-K,10-Q] [--limit N]
  [--accession A,B] [--no-documents]` (`--accession` picks named recent filings instead of the most
  recent of `--forms`). SEC fair-access rules require a User-Agent naming the requester with a contact
  address; Orvlet never invents one. The value comes from `--user-agent` or
  `ORVLET_SEC_USER_AGENT`, must contain an e-mail address, and is sent only to SEC hosts. Without
  it the command refuses before any request.
- Requests, in order and one at a time, each starting at least 120 ms after the previous response ended (below SEC's 10 per second): the
  ticker map (`www.sec.gov/files/company_tickers.json`, only for a ticker), submissions
  (`data.sec.gov/submissions/CIK##########.json`), company facts
  (`data.sec.gov/api/xbrl/companyfacts/CIK##########.json`) and the primary document of each
  selected filing (`www.sec.gov/Archives/edgar/data/<cik>/<accession without dashes>/<document>`).
  Every URL is printed. A failed request is reported with its HTTP status and is not retried. Work
  offline refuses the requests through the process guard. `ORVLET_SEC_DATA_BASE_URL` and
  `ORVLET_SEC_WWW_BASE_URL` may point at a loopback mirror for tests; any other override must be
  `https`.
- `import <file.htm|file.txt> --cik C --accession A --form F --filed YYYY-MM-DD [--company N]`
  stores a filing the user supplies; `import-facts <companyfacts.json>` stores company facts. The
  origin (`edgar` or `user`) is kept and shown.

## Sections and facts

- A filing document is converted to text (tags removed, block elements to line breaks, entities
  decoded, inline XBRL hidden headers dropped) and split into Items by headings of the form
  `Item 1A.` at the start of a line. A heading that appears twice (table of contents and body)
  resolves to the occurrence with the longest following text. Sections are cited as
  `<accession> Item <n>`. `sections <accession>` lists them; `section <accession> <item>` prints one.
- A fact is one value of the company facts JSON: taxonomy, concept, unit, value, start, end, fiscal
  year and period, form, filed date and accession. Its id is
  `<taxonomy>:<concept>@<accession>:<start|instant>..<end>`.

## Reusable financial models

`model save <name> <definition.json>` stores a model; `model list`; `model run <name> <ticker|CIK>
[--years N] [--json]`. A definition has metrics; a metric is either one concept list (the first
concept that has a value wins, for example `Revenues`,
`RevenueFromContractWithCustomerExcludingAssessedTax`) or a formula over named inputs using
`+ - * /` and parentheses. Annual values use 10-K facts with fiscal period `FY` and, for flow
concepts, a duration of 350–380 days; for each period end the fact of the earliest-filed 10-K is
used. Every output value lists the fact ids it was computed from; a metric with a missing input is
`null` with the missing concept named, never estimated. The same saved model runs unchanged for any
company with facts in the store.

## Research drafts

- `research <ticker|CIK> --question Q --model provider/model [--financial-model name]` selects up to
  12 passages from the company's stored sections by term overlap with the question (each passage
  carries its accession, Item and text) and, when given, the model run with fact ids, and sends them
  with the question in one request through the ordinary provider adapter. The model must return
  JSON claims, each with citations of kind `section` (accession, item, verbatim quote) or `fact`
  (fact id).
- **Verification is from the stored filing, not the model's word.** A `section` citation resolves
  only when the filing is in the store with an unchanged hash, the Item exists and the quote (at
  least 20 characters; whitespace, case and quotation marks folded) occurs in that Item's text. A
  `fact` citation resolves only when the fact id exists in the stored facts, and any number in the
  claim text that matches neither a cited fact nor a quote is flagged. A claim with no citation or
  any unresolved citation is withheld with its reason and never shown as supported.
- The draft is stored with each claim `proposed`. `review <draft> --accept ids --reject ids` records
  the user's decision. `report <draft> [--out file.md]` writes only accepted claims, each followed by
  its citations (accession, form, filed date, Item and quote, or fact id with value and period, and
  the EDGAR URL); it lists how many claims are pending or withheld, and states "Research notes from
  public SEC filings; not investment advice."

## Non-goals

Price or market data, licensed datasets, portfolio or trading actions, advice, background polling,
full-text search over EDGAR, XBRL instance parsing beyond company facts.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/filings-command.row1486.test.ts`): a loopback
  EDGAR mirror serving the real Apple submissions and company facts JSON (fetched from
  `data.sec.gov` once for this test) and a real Apple FY2024 10-K document; refusal without a
  User-Agent and zero requests; fetch order, spacing and printed URLs; stored hashes; Items found;
  a saved model run for revenue, net income and gross margin with fact ids; a scripted model's
  claims verified, a fabricated quote and an unknown fact withheld; review and report with only
  accepted claims; a changed stored document refusing verification.
- Real local model (`scripts/verify-rescope-domain-real-model.mjs --row 1486`): the same store,
  a real GGUF answering a question; every shown claim resolves.
