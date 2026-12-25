# Adapter soup and interpolation sweep (row 2824)

Model Studio → Adapter soup: pick 2–4 adapters of one base and a held-out set. The worker `soup` command writes the exact weighted sum of their LoRA updates as one adapter of rank sum(r): concatenate `lora_a` along the rank axis and `lora_b` (scaled by weight × scale ratio) along its rows. For two adapters the sweep scores 2–11 evenly spaced mixing points on the same set (`evaluate-set`), plots held-out loss against weight, and **Save chosen point** writes a new adapter (record lists parents, hashes and weights). Different bases, layers or ranks per layer are refused.

## Verification
`native/train-worker/tests/test_adapter_soup_row2824.py` (exactness, endpoints, refusals); `tests/studio-soup-row2824.test.ts`; real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2824/`.

## Not run

- Soups of more than two adapters in the app (python tests cover more); DoRA adapters (refused).
