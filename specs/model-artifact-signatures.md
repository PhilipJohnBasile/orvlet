# Signed local model artifacts and publisher trust

## Product behavior and ownership

Model library rows expose **Signature**. Opening it performs an explicit local verification and
shows unsigned/trusted/unknown/revoked/invalid, the self-declared publisher label, full SHA-256
public-key fingerprint, covered file count and result detail. **Trust this fingerprint** and
**Revoke this fingerprint** are explicit local actions. A label is not verified publisher identity;
users compare fingerprints through an independent channel. No network, key discovery, telemetry,
automatic trust, model/source deletion or filesystem rewriting occurs during verification.

The native EngineModelHost owns the trust store under its state directory and serializes trust
changes with its existing turn gate. The UI reads through providerSettingsService → engine port →
Host/Main validated bridge → native stdio. No signing private key is kept by the desktop. Trust
records survive restart; revocation remains a stored decision. Unknown or malformed trust-store
versions fail closed for signed models, without replacing the file.

Unsigned models remain supported by default. Signed artifacts require a valid signature, exact
artifact coverage, matching hashes and a trusted fingerprint before native model admission.
Unknown, revoked, malformed, missing-covered-file and tampered signatures refuse loading. Trust
changes release loaded model state under the existing owner so revoked keys cannot continue serving
from a previous admission. This policy concerns native local model artifacts, not remote providers.
No global requirement that every model must be signed is introduced.

## Open format version 1

An MLX/directory model carries `.orvlet-signature.json` at its root. A GGUF model carries
`<primary-filename>.orvlet-signature.json` beside the primary file. GGUF split manifests cover the
entire named shard set. Extensionless GGUF files, including Ollama blobs, use the same filename-plus-sidecar convention. A `.base` bundle is signed as one unit without modifying it: a regular
file named `*.base` uses the filename-plus-sidecar convention, and a directory named `*.base`
carries `<bundle-name>.orvlet-signature.json` beside the bundle in its parent directory, with the
bundle name as `entrypoint` and manifest paths prefixed by it (for example
`thing.base/config.json`), covering every regular file inside the bundle recursively. Directory manifests cover every regular file recursively except the root
signature, the local `.orvlet-model.json` download record, `.DS_Store`, and `.git` metadata. Symlinks,
nonregular entries, traversal, duplicate paths and unsupported counts are refused for signed models;
ordinary unsigned cache symlinks retain existing behavior.

The envelope has exactly `version: 1`, `algorithm: "Ed25519"`, `publicKey` (standard Base64 of the
32-byte raw public key), `signature` (Base64 of the 64-byte signature), and `payload` (Base64 of the
canonical manifest bytes). Ed25519 signs the UTF-8 domain separator `orvlet.model-artifacts.v1\n`
followed by those exact payload bytes. Fingerprint = lowercase SHA-256(raw public key).

The payload has exactly `version: 1`, `publisher` (1–256 printable ASCII characters), `entrypoint`
(`.` for a directory, primary filename for GGUF and other single files, bundle directory name for
a `.base` directory bundle), and `files` (1–512 records sorted by ASCII path).
Each record has exactly `path` (relative, safe ASCII components), `size` (integer 0…2^53−1), and
`sha256` (64 lowercase hex characters). Payload and envelope use compact JSON, sorted object keys,
unescaped slashes and no extraneous whitespace; envelope may end with one newline. Re-encoding
must reproduce bytes exactly, rejecting duplicate keys and alternate interpretations. Maximum
envelope size is 256 KiB. No executable code or proprietary runtime format is required.

A local Node authoring utility provides explicit key generation and manifest signing using Node's
standard Ed25519 implementation. It never downloads artifacts or signs outside the selected root.
Private keys must be outside the artifact root. Publisher key files are not installed or uploaded
by the UI. This utility and the native CryptoKit verifier independently implement the format.

## Integrity and admission

Verification opens regular files without following symlinks, streams SHA-256, and compares size,
device/inode and nanosecond modification/change identities before and after reading. The envelope
and complete artifact inventory are checked again before publishing a verification result. Any
observed concurrent change fails closed; the verifier does not lock files against future writes.
Admission rechecks receipts and revalidates artifacts after loading. A verified receipt is reusable only while envelope bytes, artifact
inventory/identities and current local trust decision remain unchanged. Admission checks run before
loading chat/draft, embedding and image artifacts, including already-resident paths and
auto-discovered companion drafters (such as nested `<model_dir>/dflash2/` packages). When an
auto-discovered nested companion carries a signature sidecar or is pinned in the local trust store,
unknown, revoked, tampered, or sidecar-removed states refuse loading fail-closed with
`model_signature` (HTTP 403) even when the parent model itself is unsigned. Effective draft
companions (explicit or auto-discovered) are resolved once per load/reuse decision, retain a
concrete artifact fingerprint (file identities, metadata digests, and bounded safetensors header or
small-file digest) bound to the resident slot, and revalidate both signature admission and artifact
fingerprint before slot reuse and before slot publication so in-place replacements cannot serve
stale resident weights. No persistent inference cache or previous badge substitutes for current
trust.

Explicit downloads include an available signature sidecar and verify its signature/file integrity
before atomic installation. Installation may retain an unknown publisher's files for review; it
does not grant loading authority. Revocation and unknown trust still apply when loading. Verification
never deletes failed downloads or existing user artifacts as a trust-policy side effect.

## Qualification

Require trusted, unknown, unsigned, tampered, revoked, wrong-key, malformed/duplicate manifest,
path/symlink escape, incomplete coverage, changed-during-verification and corrupt-store fixtures.
Exercise the actual model-library control route and admission/readback, persisted trust/revocation,
and the product service/UI caller path. Keep source tests, native subprocess/real-model tests and
packaged UI acceptance distinct. No source-only signature badge qualifies the complete workflow.

### Trust lifecycle details

The Library also exposes **Publisher trust** independently of model rows. It lists locally recorded
keys and permits revocation even when the original model is removed or corrupt. Trust is granted
only from a freshly verified specific model, never from the publisher list. Trusted model locations
are pinned in the local trust store: removing their sidecar cannot silently downgrade them to
unsigned on restart. Restoring the signed bundle restores inspection; moving an unsigned model to
a different user-selected location is outside the signed location binding. Existing unsigned
locations are allowed by default. Successful trust changes unload resident chat, embedding and
image state under the same exclusive native turn. No filesystem deletion is part of this policy.

Signed-artifact admission refusals use HTTP 403 with the existing `permission_error` error envelope (native failure code `model_signature`); no inference or retry is attempted.

A signature covers the listed installed artifact set. It does not certify inference accuracy or
the content of user prompts, separately selected local LoRA adapters, or user chat-template
overrides. Both explicit draft model artifacts and auto-discovered nested companion drafters (such
as `<model_dir>/dflash2/`) are checked separately by the same admission owner before loading, before
slot publication, and on resident slot reuse.

## Authoring and verification receipt (2026-09-30)

Local authoring, with Node 26.12.0 or later and no network:

```sh
node packages/desktop/scripts/model-artifact-signature.mjs keygen /chosen/private-key.pem
node packages/desktop/scripts/model-artifact-signature.mjs sign /chosen/model /chosen/private-key.pem 'Publisher label'
```

Key generation and signature creation use exclusive writes. Neither command overwrites existing
keys or signatures. Signing streams file hashes; the private key must remain outside the model
root. The public fingerprint printed by the utility is the fingerprint shown by the Library.

Executed qualification:

- Native release build and 30 tests across `ModelSignatureTests`, `ModelDownloadTests`,
  `HubCatalogTests`, `ModelDeleteTests`, and `EmbeddingLifecycleTests` passed. Coverage includes
  unsigned/unknown/trusted/revoked/restart, wrong keys, Boolean versions, duplicate JSON keys,
  changed files/inventory, symlinks, stale decisions, corrupt stores preserved, GGUF shard sets,
  cancellation during hashing, extensionless Ollama blobs, download installation/refusal with
  staging preserved, and revocation serialized behind an active embedding turn.
- Four Node/rendered React tests passed: bounded request/response contracts; service/Host command
  forwarding; independent Node Ed25519 authoring; Library action → inspection → explicit fingerprint
  confirmation → trust → revoke. Cancelled confirmation sends no trust mutation.
- A real release subprocess test drove the actual settings service → Host bridge → Main supervisor
  → native control path. It used temporary copies of cached `mlx-community/Qwen3-0.6B-4bit`
  (12 covered artifacts) and `bartowski/Llama-3.2-1B-Instruct-GGUF` (one Q4_K_M file), with no
  download or modification of original cached models. Both refused unknown trust with HTTP 403,
  loaded after explicit trust, generated two tokens, unloaded on revocation, retained revocation
  across restart, refused a tampered artifact, and refused sidecar removal across restart.
  The existing unsigned MLX model remained loadable.
- Shared/services/UI/desktop TypeScript build passed. Architecture check reported zero violations.
  Full lint/typecheck were run; the final concurrent checkout had unrelated in-progress SDK
  calibration errors (including its 401-line lint limit), so those repository-wide gates belong
  to integration. The required freshness script attempted its internal fetch and was blocked by
  the filesystem sandbox at `.git/FETCH_HEAD`; this task did not escalate or mutate Git.

Receipts: `/private/tmp/orvlet-signatures-native-final.log`,
`/private/tmp/orvlet-signatures-ts-ui-final.log`,
`/private/tmp/orvlet-signatures-model-final.log`,
`/private/tmp/orvlet-signatures-scoped-typecheck-final.log`, and
`/private/tmp/orvlet-signatures-architecture-final.log`.

Re-run 2026-11-03 (row 1425): 5 Node/rendered-UI tests passed (including the `.base` bundle
case) and the actual release-process workflow passed for both signed MLX and GGUF copies (403
before trust, load and two-token generation after explicit trust, revoke/unload persisted
across restart, tamper and sidecar-removal refusal; unsigned MLX still loads). The Swift run
via `run-orvlet-engine-swift.mjs test -c release` covered 44 tests across the same five suites
and failed on one stale expectation: HubCatalogTests still expects GGUF `details.files` to be
sidecars-only, but the row-2457 per-file GGUF picker widened that set to include the variant
files (the sidecar itself is retained, and ModelSignatureTests pass). That expectation was
updated to the picker-era exact set the same day and the five suites re-ran green
(44 tests passed). Receipt:
`docs/parity-workstreams/receipts/row1425-20261103-r2/`.

This is a working native Library workflow with an independently authored signature, not a shipped
package receipt. Packaged Electron interaction, real signed image-model generation and real signed
draft-model generation were not run in this qualification. The signature proves artifact integrity
and possession of a locally trusted key; publisher identity remains the user's fingerprint decision.
