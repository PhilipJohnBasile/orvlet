# Content Credentials for images and audio

Parity ledger row 1512 ("Preserved media credentials and optional verification"). Orvlet shows the
C2PA Content Credentials that an image or audio file carries, keeps them when it copies the file, says
so when an operation cannot keep them, and verifies them on this Mac only when the user asks. It never
uploads media to a verification service, ships no trust list, and never presents a result as proof of
authorship, truth or AI/human origin.

## Scope

- **Read and verified:** C2PA manifest stores embedded in JPEG (APP11 JUMBF segments, multi-segment
  reassembly), PNG (`caBX` chunk) and WAV (RIFF `C2PA` chunk), claim versions 1 and 2.
- **Recognised but not read:** WebP, GIF, TIFF, MP3, FLAC and ISO media (MP4, MOV, M4A, HEIC, AVIF).
  These are reported as *Unknown: Orvlet cannot read Content Credentials in this file type*, even when
  the file does carry credentials. Hard bindings other than `c2pa.hash.data` (for example
  `c2pa.hash.bmff`, `c2pa.hash.boxes`) are reported as not checked, so the result is Unknown.
- **Remote manifests:** a file whose XMP `dcterms:provenance` points to credentials stored elsewhere is
  reported as *Unknown*; Orvlet does not fetch the URL.
- **Invisible watermarks:** provider watermarks that only the provider can detect (image or audio) have
  no local verifier. Every report lists them as *not available* and says that this says nothing about
  whether such a watermark is present. Announcements that a provider embeds a watermark do not mean a
  local model emits or verifies one.

## States

Two values describe a file (`packages/shared/src/media-credentials/types.ts`):

- **Presence:** `present` (an embedded manifest store), `absent`, `remote` (only a reference),
  `unsupported-format`, and `stripped` (only from a comparison: the original had credentials and the
  copy has none).
- **Verification:** `not-run` until the user presses Verify; then `valid`, `invalid` or `unknown`.
  - `valid`: the COSE_Sign1 claim signature verifies with the certificate embedded in the signature, the
    signing certificate follows the C2PA certificate profile and every certificate in the embedded chain
    is signed by the next one, the certificate is inside its validity period (or a timestamp is present,
    see below), every hashed assertion URI in the claim matches the stored assertion, the
    `c2pa.hash.data` binding matches the file bytes, and every ingredient manifest in the file has an
    intact signature and assertions. The summary always adds that the signer is not checked against a
    trust list.
  - `invalid`: any of those checks fails (an edited file, a changed claim or assertion, a missing
    referenced assertion, a manifest store that cannot be read), or the manifest structure is not one
    the official reader accepts (see *Manifest structure* below). A signing certificate whose public
    key this system rejects as malformed (WebCrypto `DataError`) is a signature mismatch, so `invalid`.
  - `unknown`: nothing to verify (absent, remote, unsupported format) or a check Orvlet cannot run (an
    unsupported algorithm or hard binding, a key type this system's WebCrypto does not support, a
    certificate outside its validity period when only an unverified timestamp could cover it).

Missing credentials are **Unknown**, never "human made" or "not AI". A valid signature is never shown
as trusted, true or as identifying the author; the details list declared values (title, generator,
actions, digital source type, ingredients) as *declared*. Unsigned XMP declarations (IPTC digital
source type) are shown separately as unsigned.

## Verification

`verifyMediaCredentials(bytes)` (`@orvlet/shared/media-credentials`) is pure TypeScript over
WebCrypto (`globalThis.crypto.subtle`), so the renderer, Main and tests run the same code:

- COSE algorithms ES256, ES384, ES512 (raw `r‖s` ECDSA), PS256, PS384, PS512 (RSA-PSS; an
  `id-RSASSA-PSS` certificate key is re-labelled `rsaEncryption` for import, the PSS algorithm still
  comes from COSE) and Ed25519. Sig_structure `["Signature1", protected, h'', claim bytes]`.
- Certificates: the first `x5chain` certificate (protected header preferred) supplies the key, subject,
  issuer and validity. Every certificate in the chain is read strictly (canonical DER lengths, every
  TBSCertificate field in order with its expected type, no trailing bytes, identical outer and TBS
  signature algorithms, no repeated extension); a malformed one is `invalid`.
  - **Profile:** the signing certificate must be X.509 v3 with a key usage extension that allows
    digital signatures and not certificate signing, basic constraints that are not a CA, and an
    extended key usage that is not `anyExtendedKeyUsage` and includes one the official reader accepts
    (emailProtection, documentSigning, timeStamping, OCSPSigning, `c2pa-kp-claimSigning`
    1.3.6.1.4.1.62558.2.1, or 1.3.6.1.4.1.311.76.59.1.9). Otherwise `invalid` (official
    `signingCredential.invalid`).
  - **Chain signatures:** each certificate's signature is verified with the next certificate's key
    (ECDSA, RSA PKCS#1 v1.5 and RSA-PSS with SHA-256/384/512, Ed25519), and a self-issued last
    certificate with its own key. A mismatch is `invalid`; an algorithm Orvlet does not check (for
    example SHA-1) is `unknown`. This matters most for claim v1 files that carry the chain in the
    unprotected COSE header, outside the claim signature, where any certificate byte (including the
    signer name shown in Details) could otherwise be changed without detection. A lone unprotected
    certificate whose issuer is not in the file cannot be checked and is `unknown`. Orvlet is stricter
    here than the official reader, which reports such an edited certificate as valid but untrusted.
  - Chains are not checked against any root and nothing is trusted. Timestamps (`sigTst`, `sigTst2`)
    are detected but not verified.
- Hashed URIs: SHA-256/384/512 over the assertion superbox payload (description box and content
  boxes, without the superbox header), relative (`self#jumbf=c2pa.assertions/...`) or absolute
  (`self#jumbf=/c2pa/<manifest>/...`).
- Data hash: the file bytes with the assertion's exclusion ranges removed, read from the one hard
  binding assertion the claim references (see *Manifest structure*).
- Ingredients: every `c2pa.ingredient*` assertion the active claim references has its hashed URIs to
  the parent manifest (`activeManifest`, or `c2pa_manifest`) and, when present, the parent's
  `claimSignature` checked against the stored boxes, in addition to the parent's own signature,
  structure and assertion hashes. A changed parent box fails even where the parent signature still
  verifies (for example a byte of its COSE padding).

### Manifest structure

The verifier never picks "the first box of the right type". A manifest is `invalid` when:

- it has more than one claim box or more than one claim signature box;
- its claim box label is neither `c2pa.claim` (claim v1) nor `c2pa.claim.v2` (an unsupported claim
  version, never read as v1);
- the claim's `signature` URI does not resolve, or resolves to anything other than this manifest's
  claim signature box (for example a relabelled `c2pa.signature` box);
- the COSE_Sign1 payload is not nil (C2PA signs the claim as a detached payload);
- any C2PA superbox is unlabelled or not requestable, or a JUMBF description box declares an ID,
  signature or private box (toggles `0x04`, `0x08`, `0x10`) that it does not contain;
- a C2PA box label contains `/` or `=` (it cannot be addressed by a JUMBF URI; the official reader
  rejects such a manifest label), or two manifests in the store share a label;
- its assertion store has two assertions with the same label (for example a second `c2pa.hash.data`
  appended after signing; official `AssertionNotFound`), an assertion the claim does not reference, or
  the manifest has more than one assertion store;
- the claim references the same assertion twice, or references a box that is not an assertion of this
  manifest's own assertion store;
- the claim references more than one hard binding (`c2pa.hash.*`).

Only the assertions the claim references are used: each is the exact box its hashed URI resolves to.
A URI step that matches two sibling boxes resolves to nothing. Summaries (actions, digital source
types, ingredients, the assertion list), the hard binding and the ingredient checks read only these
boxes, never a box that is merely present in the store, so an unsigned box can neither bind the file
nor change what Details declares.

Absolute URIs (`self#jumbf=/c2pa/...`) start at the manifest store whatever its own label says, as the
official reader does.
- Input is untrusted: CBOR depth, item counts and lengths, JUMBF box counts and DER lengths are bounded.

Inspection without verification (`inspectMediaCredentials`) is synchronous, does no cryptography, and
only reports what the file declares.

## Where it appears

- **File preview (images and audio).** Below a previewed raster image a *Content Credentials* bar shows
  the presence state at once (from the bytes the preview already read) and a **Verify on this Mac**
  button. Audio previews stream the file, so the bar reads the file (up to the preview limit, 8 MB)
  only when the user presses Verify, through the existing file service (local and remote workspaces).
  **Details** lists the signer certificate, declared values, every check with its outcome, the
  watermark row and the notices. When the previewed file changes and is reloaded, any earlier result is
  dropped, so an edited file never keeps a stale *Valid* badge. SVG previews show no bar.
- **Images panel (Settings → Model library → Images).** Each gallery card has a compact bar (badge and
  **Verify**). **Save…** still writes a byte-exact copy, then compares the credentials of the original
  and the written file and reports the outcome (`preserved`, `stripped`, `changed`, `added`; `none`
  stays quiet). **Copy** puts pixels on the clipboard; when the image had credentials, the status says
  that the clipboard does not carry them and that Save… keeps them. Image edits (Fill) and generated
  images are new files: the engine does not sign them, so they show *Unknown: no Content Credentials*;
  the source file is never changed.
- Orvlet adds no network requests: no verification service, no remote manifest fetch, no OCSP/CRL, no
  timestamp authority.

## Verification evidence

- `tests/media-content-credentials.row1512.test.ts` runs the verifier over a committed corpus generated
  with the official C2PA SDK (`c2pa-python`, c2pa-rs) and compares every result with the official
  reader's verdict recorded beside the fixtures, plus a third-party sample (c2pa-python's `C.jpg`,
  claim v1, PS256, timestamped), stripping comparisons and malformed inputs. Structural mutants
  (`mutant-*`: relabelled signature and claim boxes, a corrupted signing key, a duplicate signature
  box, malformed description toggles, a non-detached COSE payload, changed ingredient boxes) carry
  official-reader verdicts too; a file the official reader rejects or reports as invalid must never be
  `valid` in Orvlet.
- A single-bit sweep over every byte of seven signed manifests (27,978 files) found no file that Orvlet
  calls `valid` and the official reader does not; Orvlet is stricter on 80 altered files (it reports
  `invalid` where the official reader re-serialises or ignores the changed bytes) and reports
  `unknown` on 74 (an unrecognised manifest store or an unsupported COSE algorithm). Details are in the
  receipt.
- The second verifier repair adds assertion-store mutants (duplicate and unreferenced assertions, a
  forged hash binding moved into another image) with official verdicts, and
  `official-reader-mutations.json`: edits of `C.jpg` (applied in memory by the test) with official
  verdicts, including every single-bit edit of its manifest store that the earlier code called
  `valid` while the official reader did not. A single-bit sweep over every byte of C.jpg's manifest
  store (51,240 edits) and of eight signed fixtures now finds no file that Orvlet calls `valid` and
  the official reader does not.
- The real-app run is recorded in
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1512/README.md`.
