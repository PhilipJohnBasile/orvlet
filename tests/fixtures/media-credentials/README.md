# Content Credentials fixtures (row 1512)

Small media files for `tests/media-content-credentials.row1512.test.ts` and the real-app run in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1512/`.

- `unsigned.*`: a 64×48 gradient PNG (written with zlib), the same image as JPEG (macOS `sips`), and a
  0.5 s 8 kHz sine WAV.
- `signed-*`: those files signed with the official C2PA SDK, `c2pa-python` 0.38.0 (c2pa-rs 0.91.0),
  thumbnails disabled, by throwaway test certificates (a test root CA and ES256, ES384, PS256 and
  Ed25519 signers, subject organisation "Orvlet Test Fixtures"). The private keys were deleted; they
  are not in the repository. The certificates are not on any trust list.
- `altered-pixels.jpg|png`, `altered-samples.wav`: the signed files with one media byte changed (PNG
  IDAT re-compressed with a valid CRC), manifest untouched.
- `tampered-claim.jpg`: one byte of the signed claim (its title) changed.
- `tampered-assertion.jpg`: one byte of the signed actions assertion changed.
- `stripped-reencoded.jpg|png`: the signed files re-encoded by `sips`, which drops the manifest.
- `derived-with-ingredient.jpg`: the stripped JPEG signed again with `signed-es256.jpg` as a
  `parentOf` ingredient (two manifests).
- `remote-reference.jpg`: signed with `no_embed` and a remote URL on the reserved `.invalid` domain;
  only an XMP `dcterms:provenance` reference is embedded.
- `signed-es256.gif`: a signed GIF, a format Orvlet recognises but does not read.
- `upstream-c2pa-python-C.jpg`: `tests/fixtures/C.jpg` from the `c2pa-python` 0.8.3 source
  distribution on PyPI (sdist SHA-256
  `29e89ebbe0ef659af67f271a7ac0489119442e658698549fc74a3f7a9d249c8a`), signed by the C2PA test signing
  certificate (claim v1, PS256, timestamped, c2pa-rs 0.26.0). c2pa-python is licensed MIT OR
  Apache-2.0, Copyright Adobe; the file is used unchanged as test data.
- `mutant-*` (verifier repair): byte edits of the signed files, written by `generators/mutants.py`
  without any signing key: the `c2pa.signature` box relabelled (`c2pa.signaturX` in JPEG, PNG, WAV
  and in the ingredient's parent manifest; the single-bit `c2pa.signeture`), the claim box relabelled
  `c2pa.claim.v3`, one bit of the signing certificate's P-256 public key flipped, a second signature
  box added to the PNG manifest, claim description toggles that declare a missing ID or hash, the
  COSE payload slot changed from nil, and one byte of the parent manifest's COSE padding changed.
- `mutant-dup-*`, `mutant-transplant*`, `mutant-unreferenced-actions.jpg` (second verifier repair),
  written by `generators/assertion-mutants.py` without any signing key: a forged second
  `c2pa.hash.data` (hashing edited pixels) appended to, or inserted before the signed one in the
  assertion store; that forged manifest moved into a different 200×200 PNG; the unchanged signed
  manifest moved into that PNG; a second `c2pa.actions.v2` declaring `trainedAlgorithmicMedia`; the
  same forged actions under the unreferenced label `c2pa.actions.v2__1`.
- `official-reader-mutations.json`: edits of `upstream-c2pa-python-C.jpg` that the test applies in
  memory, each with the official reader's verdict (`generators/c-mutations.py`): every single-bit edit
  of its manifest store that the pre-repair verifier called valid while the official reader did not
  (signing-certificate and manifest-label bytes), the manifest-label edits the official reader
  accepts, and the signer common name replaced in the unprotected certificate.
- `official-reader-verdicts.json`: the verdict of the official reader (`c2pa.Reader`, c2pa-python
  0.38.0, remote manifest and OCSP fetching off) for every file. `remote-reference.jpg` is not read by
  it because that would need a network fetch.

Generator scripts: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1512/`.
