# Signed model bundle (row 2817)

Model Studio → Publish signed bundle to a folder / registry folder, and Import bundle. `StudioBundles` (Main) keeps an Ed25519 key in `studio/signing-key.json` (0600) and writes `<name>.orvlet-model/` with the files (`adapter/` or `model/`, base tokenizer, `MODEL_CARD.md`, `recipe.json`, `evaluations.json` when they exist, else listed under `omitted`), `bundle.json` (SHA-256 and size of every file, signer public key and fingerprint) and `bundle.sig` (signature over the canonical manifest). A registry is a folder with `registry.json` and `bundles/`; it can be a mounted LAN share. Import re-hashes and verifies the signature (`inspect`), refuses an unknown signer unless the user trusts it, stages and re-hashes the copy, and only then renames it into the adapters or models folder; a changed, missing or extra file, or a forged manifest, imports nothing. Routes export as kind `route` (inspect only).

Not covered: a direct LAN peer transfer protocol: use a registry folder on a shared mount.

**Browse registry…** reads the index of an explicitly selected folder through Main. It shows each
entry's name, kind, bundle path, signer fingerprint and publication time. Index metadata is for
discovery. A separate **Import bundle…** action verifies the actual bundle files and trust as above.
An empty index and an unreadable index have distinct states, and a cancelled picker leaves the
current list in place.

## Verification
`tests/studio-bundle-row2817.test.ts`; real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2817/`.

## Not run

- Sharing between two machines (only through a registry folder; no LAN discovery); trust of a second signer.
