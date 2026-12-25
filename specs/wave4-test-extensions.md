# Wave-4 test extensions (rows 565, 804, 941, 962, 1140, 625, 1563, 1526, 1593)

Test-only additions closing wave-3 remainder assertions named in
/tmp/wave3-*.json against v475 `requirementRevision.acceptance` gates
in docs/orvlet-parity-ledger.html. No product behavior change is
intended; if a new assertion fails against correct product behavior
(row 625 zero-request clause), the strongest true pre-flight
statement is tested instead and the unmatched gate wording is
reported in /tmp/wave4-testext.json.

Per row:
- 565: fired scheduled task yields exactly one bridge delivery; token-less config round-trip reports missing-token state.
- 804: replay poll starts no second task; no-mention and wrong-repo comments start no task.
- 941: replayed PR event schedules no duplicate; recording forge double asserts reads-only calls.
- 962: approval-denied write refused (mail/Drive/Slack paths available in suite).
- 1140: four mutation runs each must make the workflow suite fail.
- 625: pre-flight signed-out refusal, strongest true statement, plus explicit unmatched wording.
- 1563: summary.json route=ssh for rank 2; exit-255 surfaced in Train card.
- 1526: per-child usage rollup into parent totals; parent cancel / one-child failure settlement.
- 1593: loopback OpenAI-compatible double through Strata template: Fetch models + one-tool-call task.
