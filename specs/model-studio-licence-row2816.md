# Model card and licence check for derived models (row 2816)

Model Studio → "I will use derived models for" (personal, internal, sharing, commercial; default personal; stored in `studio/licence.json`). `checkLicence` maps the parent model licence category and the use to allow, warn or block: permissive allows; copyleft warns for sharing and commercial use; non-commercial blocks commercial use and warns on sharing; restrictive blocks sharing and warns otherwise; unknown blocks sharing and commercial use. Creating (`startTraining`), fusing, exporting GGUF, exporting an adapter bundle, publishing a signed bundle, averaging adapters, and exporting a route refuse with the reason on `block`, and return the verdict as `licence` on `warn`. **Write model card** (`modelCard`) writes `MODEL_CARD.md` beside the adapter: parents and licence verdict, data sources (name, SHA-256, counts), recipe, measured scores (final losses, paired evaluation reports, registry evaluations) and derived builds.

## Verification
`tests/studio-licence-row2816.test.ts`; real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2816/`.

## Not run

- Parent licences read from the Engine's catalog only; licence text itself is not parsed.
