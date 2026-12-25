# Web research with source triangulation (`/research`)

## Overview

`/research <question>` answers a question from web sources and publishes a cited report. It is the
`deep-research` skill of the bundled guide plugin
(`apps/orvlet-cli/packages/orvlet-guide-plugin/skills/deep-research/SKILL.md`): a `CreateWorkflow`
script (`specs/dynamic-workflows.md`) whose actors use the provider-independent `WebSearch` and
`WebFetch` tools (`specs/web-search.md`). No separate Orvlet search service implements this workflow.

## Pipeline and ownership

1. **Plan.** A planner actor with no tools returns 3–5 queries (`MAX_QUERIES`), at least one aimed at
   the first-party source and at least one at independent reporting, so facts can be cross-checked.
2. **Search and read.** One researcher per query gets only `WebSearch` and `WebFetch`, searches, then
   reads up to `SOURCES_PER_QUERY` returned pages (up to `MAX_SOURCES` total). Search comes first: a
   researcher fetches only URLs its WebSearch results returned or that appear as links on a page it
   fetched, never constructs, guesses or enumerates URLs, makes at most `perQuery + 2` WebFetch calls and
   at most two WebSearch calls (never the same query twice, and without `allowed_domains`/`blocked_domains`,
   which models filled with guessed domains that hid independent sources), and when the results allow reads at least two
   different websites, a first-party source and independent reporting. Its WebFetch prompts ask for the
   page's exact sentences, since a quote paraphrased by WebFetch's side model is dropped below
   (instructions; the provenance rule below is what code enforces). Each factual finding
   includes the exact page URL, title and a short quote copied from the page. Unreadable or denied pages
   are listed separately; search snippets alone are not read-source evidence. Only these researcher
   findings may support the final labels.
   **Recovery.** An actor that ends its typed ask without `submit_result` is nudged once by the
   runtime (`specs/dynamic-workflows.md`); if the ask still fails, the template catches the error and
   asks the same researcher once more to stop using tools and submit what it already has. If that ask
   fails too, the query yields no findings, is counted in `failedQueries` and is named to the writer.
   The checker gets the same single re-prompt; if it still fails, there are no assessments, every
   claim is `single-source`, and `checkFailed` is `true`. One actor that does not submit never fails
   the run.
3. **Check.** A checker actor with only `WebFetch` assesses each relevant source independently for a
   narrow factual proposition. It returns the exact URL, one of `supports`, `refutes` or `unclear`, an
   exact quote copied from that URL's researcher finding, and `primary: true` only for a first-party
   source that directly establishes the fact. It includes supporting and refuting sources, groups sources that state the
   same fact under one proposition (one evidence entry per source), and does not return one overall claim
   status. Each proposition is one simple positive statement; `refutes` means the quote gives a different,
   incompatible value for the same thing (license, date, number), and a quote that only adds detail, gives a
   reason or agrees is never `refutes` (real-model runs mislabeled agreeing quotes as refutations).
   Researchers work toward answering the question and routinely fetch a page — typically an outdated
   one — without returning a claim from it, so a conflict can sit in the fetched set unseen (real-model
   runs of 2026-10-18: the stale page was fetched in every run and cited in none). The check task
   therefore also lists every URL this run fetched successfully, and the checker must re-read each
   fetched page that no claim cites and assess whether it contradicts a proposition, quoting it the
   same way (at most 25 consecutive words, word for word).
4. **Enforce (code, not the model).** First provenance, from WebFetch receipts
   (`web.fetchReceipts()`, `specs/dynamic-workflows.md`, "WebFetch receipts"): a researcher claim is
   kept only when an actor of this run fetched its exact URL (as requested or as the final URL)
   with a 2xx response and the claim's quote is a substring of that page's extracted text. Both
   sides are compared after removing Markdown link syntax, reference markers such as `[12]`, `[a]` or
   `[citation needed]`, and emphasis characters, straightening
   curly quotes, collapsing white space and lower-casing; surrounding quote marks and a trailing
   ellipsis of the quote are ignored. Dropped claims are counted as `dropped`; failed fetches (non-2xx
   receipts) are added to the unreadable list. Then the template accepts a checker assessment only if
   the URL is valid HTTP(S), the stance is recognized, and either a kept researcher claim has that exact
   URL and the quote exactly matches a kept quote for that URL, or the quote (at most 25 words) is on a
   page this run fetched, per receipts read again after the check. The second path exists because the
   checker re-reads pages with WebFetch and quotes them directly (real-model run of 2026-10-18); its
   provenance is the same receipt check researcher claims get. It then derives each status:
   - `contradicted` if at least one accepted source directly refutes the proposition. A top-level
     checker label cannot erase that conflict;
   - `supported` if there is no accepted refutation and either at least two distinct source sites
     support the proposition or a directly relevant primary source supports it;
   - `single-source` otherwise, including when there are no accepted assessments.

   A **site** is the last two host labels (`news.example.com` and `docs.example.com` count as one
   site, `example.com`). Workflow scripts cannot load a public-suffix list, so this is deliberately
   conservative: `bbc.co.uk` and `gov.co.uk` both count as `co.uk`, so they cannot inflate support.
   An IP address is its own site. User info, port and trailing dot do not affect the host; backslash
   ends the authority as it does in web URLs; an invalid or hostless URL has no site.
5. **Cross-check.** Up to `MAX_CROSS_CHECKS` (3) claims that are not `contradicted` but are supported by
   only one site each get a cross-checker actor (`WebSearch`, `WebFetch`, same search-then-fetch rules) that
   searches with `blocked_domains` set to the claim's supporting sites (a real-model run returned pages of
   the same site otherwise) and looks for a page on a different site stating the fact or contradicting it, and returns `{url, title,
   stance, quote}` or an empty URL. Code accepts it only if the URL is valid HTTP(S), its site differs from
   the claim's supporting sites, the stance is `supports` or `refutes`, and a fresh `web.fetchReceipts()`
   shows the page was fetched with the quote on it. The accepted assessment is added to that claim's
   evidence and the label is derived again, so a second site can make it `supported` and a refuting page
   makes it `contradicted`. An answer whose page is on one of the claim's supporting sites, or whose quote is not on the page
   as fetched, is sent back to the cross-checker once with that reason (a fixable error rather than a
   silent drop). The cross-checker gets the same single re-prompt for a missing `submit_result`; a
   failed one adds nothing.
6. **Write.** A writer with no tools receives enforced labels and the research findings. It writes a
   cited Markdown report, marks every claim other than `supported` `(unverified)`, and states both
   sides where the evidence conflicts. The artifact is published with `artifact.markdown` as the run's
   primary artifact.
7. **Result.** The run returns `{ sources, supported, unverified, unreadable, dropped, failedQueries,
   checkFailed, crossChecked }` counted from kept researcher and cross-check findings, enforced labels,
   unreadable sources, claims dropped for provenance, queries whose researcher returned no findings,
   whether the checker returned nothing, and accepted cross-checks.
   Each enforced claim passed to the writer lists its accepted evidence (`url`, `stance`, `quote`).

All actors read untrusted page text as data. The planner, checker and writer do not get shell or file
editing tools. Fetches run under the task's existing permission mode; the workflow does not grant
network approvals.

## Limits and acceptance

The code enforces page provenance (the URL was fetched and the quote is on the fetched page), URL
and quote matching, independence and conflict handling for the assessments the checker returns.
Whether a quote semantically supports or refutes a proposition, and whether a source is primary,
remain model judgments: a quote that is on the page but does not say what the claim says is still
accepted. Provenance covers only WebFetch; a claim from a search snippet alone has no receipt and is
dropped. The focused integration test exercises the production WebFetch handler, receipts and
aggregation with scripted actors; the real-model test records live-model behavior.

## Verification

- `tests/research-triangulation-workflow.test.ts` runs the shipped template with only its question
  adapted, through the real dynamic workflow and WebSearch/WebFetch handlers. It serves search from a
  loopback SearXNG-compatible server and intercepts only fixture `.example` page fetches. The
  researchers must call WebFetch; their claims use the fetched text, not search snippets. The checker
  returns source-level evidence, including support for two different release years. The script derives
  that proposition as `contradicted`, drops unread URLs and unmatched quotes (including a researcher claim citing a
  URL no actor fetched and one whose quote is not on the fetched page, both caught by the receipts: `dropped: 2`), groups subdomains by
  site, and allows one primary source. It checks the actor tool lists and reports the resulting counts.
  One researcher ends its ask with text instead of `submit_result` (twice, with the runtime's nudge) and
  submits after the template's re-prompt; another never submits, and the run still completes with
  `failedQueries: 1`. With the earlier template (no recovery) the run errors and the test fails. Three
  single-site claims are cross-checked: one cross-checker searches, fetches the official docs and adds a second
  site (`supported`, `crossChecked: 1`), one cites a page no actor fetched and is rejected, one finds nothing.
  A second test runs the template's quote normalization on text with `[12]`-style reference markers.
- `apps/orvlet-cli/packages/dynamic-workflow/test/guide-skill-templates.test.ts` compiles and analyzes
  the shipped template and checks actor tool boundaries.
- `tests/research-triangulation-real-model.test.ts` is the real-model acceptance run. It is skipped unless
  `ORVLET_REAL_MODEL_GGUF` names a GGUF file. It serves that model with `llama-server` on 127.0.0.1 and answers the
  planner, researchers, checker, writer and WebFetch page-reading calls from it, with no scripted answers. Search is
  a loopback SearXNG-compatible fixture and page fetches are fixture pages (no live network). It asserts only the
  invariants code must hold whatever the model says (every counted URL was actually fetched and known, a
  `contradicted` claim has a refuting source, every accepted supporting or refuting quote is on the fetched fixture
  page under the template's comparison, result counts equal the enforced labels) and records the model's
  semantic judgments in `real-model-run.json` under `ORVLET_RECEIPT_DIR`. With `ORVLET_SEARXNG_URL` set to a
  SearXNG instance with JSON output (for example a local container published on 127.0.0.1), search goes to that
  instance and WebFetch reads the real public pages; quotes are then checked against the WebFetch receipts' page
  text. Each run also records row 1140's criterion: completed, a claim `supported` by two sites, and a claim
  `contradicted` by a refuting source. llama-server runs with fixed slots (`ORVLET_LLAMA_SLOTS`, default 5) and a
  per-slot context (`ORVLET_LLAMA_SLOT_CONTEXT`, default 65536) that is also the context window the runtime is
  told, so long researcher tool loops are compacted instead of being rejected by the server (a window much below
  64K makes the runtime compact the main session's `/research` prompt before `CreateWorkflow` is offered). A run
  that does not finish within `ORVLET_RUN_DEADLINE_MS` (default 18 minutes) is recorded as `timed-out` and fails. Results are reported in
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1140/README.md`; a run that errors, as small
  models did there, is a recorded failure and not a pass.
- Fixture pages are served by replacing `NodeHttpClientAdapter.prototype.request` for the fixture hosts, because
  WebFetch resolves host names itself with a public-address pinned lookup; replacing `globalThis.fetch` no longer
  reaches it.

## Provenance gap found by the real-model run (row 1140), closed by receipts
Real-model runs with Qwen3-30B-A3B-Instruct-2507 (see the row 1140 receipts) showed the template
accepting researcher claims for URLs that were never fetched successfully and quotes that the fetched
page does not contain (the WebFetch side model can add text that is not on the page, and the
researcher quoted that answer). The template now checks every researcher claim against the WebFetch
receipts described above before any checker assessment is considered, so such claims are dropped. A
`supported` label therefore means: the quotes are on pages this run fetched, from two sites or one
primary source, with no accepted refutation. It still does not mean that the quotes semantically
establish the claim.
