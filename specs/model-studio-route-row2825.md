# Per-domain expert routing (row 2825)

Model Studio → Expert route: choose 2–6 adapters of one base, name each domain, choose your own held-out tasks and a general model (the base or a general adapter). The router is a hashed unigram/bigram naive-Bayes classifier trained on each expert own saved training prompts (every fifth prompt held out for its accuracy). The set is scored once per expert and once for the general model (per-example losses); the routed loss takes each row from the expert the router chose. The route (router, expert hashes, evaluation) is saved; **Route it** shows which expert a prompt goes to; **Export route** writes a signed bundle (kind `route`) with the experts and `route.json`.

## Verification
`tests/studio-route-row2825.test.ts`; real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2825/`.

## Not run

- Routing between more than two experts in the app (unit tests cover more); learned (neural) routers.
