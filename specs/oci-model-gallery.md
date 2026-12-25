# Policy-verified OCI model gallery

`orvlet gallery` reads a model gallery that a publisher keeps in an OCI registry. It trusts a
gallery entry only after it has verified the publisher signature, the registry and repository
binding and every digest against a verification policy that the caller chose explicitly. A
last-good copy is kept per policy. It is used only after a transient network failure, and only
when the same policy is still valid. This is a light CLI command: it does not start the agent
runtime and it has no desktop or UI surface yet.

Related: `specs/model-artifact-signatures.md` (row 1425; the signature on installed model files).
The gallery signature in this document covers the gallery index in the registry. It does not
replace the artifact sidecar, and it does not change native model admission.

## Explicit policy

Nothing is trusted by default. There is no built-in registry, publisher, key or catalog. Every
command needs `--policy <file>`, a JSON document in the following form:

```json
{
  "version": 1,
  "registry": "127.0.0.1:5005",
  "repository": "acme/gallery",
  "reference": "latest",
  "modelRepositories": ["acme/models"],
  "publishers": [
    { "identity": "Acme Models <models@acme.test>", "publicKey": "<Base64 raw Ed25519 key>" }
  ],
  "revokedFingerprints": [],
  "revokedDigests": [],
  "notAfter": "2027-01-01T00:00:00Z",
  "plainHttpLoopback": true
}
```

- `registry` is `host[:port]`, compared exactly. `repository` and each `modelRepositories` item
  are OCI repository names. `reference` is a tag or a `sha256:` digest. A digest pins the gallery.
- `publishers` lists 1–16 publisher keys. Each key has an `identity` (1–256 printable ASCII
  characters) that the signature must state exactly. The fingerprint is lowercase
  SHA-256(raw public key), as in the artifact signatures.
- `revokedFingerprints` and `revokedDigests` are caller decisions. A revoked key, or a revoked
  gallery manifest, model manifest or blob digest, is refused.
- `notAfter` is optional. After that time the policy is no longer valid, and nothing is verified
  under it, including the cache.
- HTTPS is used unless `plainHttpLoopback` is true **and** the registry host is `127.0.0.1`,
  `[::1]` or `localhost`. Plain HTTP to any other host is refused.
- Unknown fields, duplicate publishers or fingerprints, and malformed values are refused before
  any network request.

The policy hash is SHA-256 of the canonical JSON of the parsed policy: sorted keys, no
whitespace. Any change to the policy, including a new revocation, is a new hash.

## Registry objects

The client speaks the OCI Distribution API v2 with anonymous access. Every request is a single
`GET` with a 30-second timeout. There is no retry, no redirect to another host, no token service
and no proxy discovery.

1. **Gallery manifest**: `GET /v2/<repository>/manifests/<reference>`, accepting
   `application/vnd.oci.image.manifest.v1+json`. The client hashes the bytes it received. That
   hash is the gallery digest. When the reference is a digest, or the registry sends
   `Docker-Content-Digest`, they must match. The manifest has `schemaVersion: 2`, that media type,
   at most 4 MiB, and exactly one layer whose `org.opencontainers.image.title` annotation is
   `orvlet-gallery-index.json`.
2. **Signature**: the manifest tagged `sha256-<hex of the gallery digest>.orvlet-sig` in the same
   repository, with exactly one layer titled `orvlet-gallery-signature.json`. This is the same
   tag scheme that cosign uses. The layer is an envelope (at most 256 KiB):
   `{"algorithm":"Ed25519","payload":"<Base64>","publicKey":"<Base64>","signature":"<Base64>","version":1}`.
   Ed25519 signs the UTF-8 text `orvlet.oci-gallery.v1\n` followed by the payload bytes. The
   payload is canonical JSON with exactly these fields: `version: 1`, `type:
   "orvlet.oci-gallery-signature"`, `identity`, `registry`, `repository`, `manifestDigest`, and
   `issuedAt` (ISO 8601).
3. **Index**: the layer blob, `GET /v2/<repository>/blobs/<digest>`, at most 4 MiB. Its SHA-256
   and size must match the descriptor. The index is
   `{"version":1,"entries":[{"name","description?","format":"gguf"|"mlx","repository","manifestDigest"}]}`
   with 1–1024 entries and unique names. A `name` is two or three safe path components
   (`publisher/model` or `publisher/model/variant`). Each entry's `repository` must be listed in
   `modelRepositories`.
4. **Model entry**: `GET /v2/<entry repository>/manifests/<manifestDigest>`. It is verified like
   the gallery manifest. Its layers are the model files. Each has a safe relative
   `org.opencontainers.image.title`, a `sha256:` digest and a size. There are 1–512 layers and no
   duplicate paths. A `gguf` entry has one or more `.gguf` files at the top level.

Manifests made by ORAS (`oras push`, oras-py) have this shape. Any config descriptor is accepted
and is not fetched.

## Verification order

A gallery is trusted only when all of the following hold, in this order. Each failure has a
stable code. The first failure stops verification.

| Check | Failure code |
| --- | --- |
| Policy parses and `notAfter` has not passed | `policy_invalid`, `policy_expired` |
| Manifest digest equals the pin and `Docker-Content-Digest` | `digest_mismatch` |
| Gallery digest is not in `revokedDigests` | `revoked` |
| A signature manifest exists for this digest | `unsigned` |
| The envelope parses, its key is in `publishers`, its fingerprint is not revoked | `signature_invalid`, `unknown_publisher`, `revoked` |
| Ed25519 verifies | `signature_invalid` |
| The payload names the policy's registry and repository, this digest, and the identity recorded for that key | `wrong_identity`, `wrong_subject` |
| The index blob matches its descriptor digest and size and parses | `digest_mismatch`, `index_invalid` |
| Each entry's repository is allowed | `index_invalid` |

A network error, a timeout, and HTTP 408, 429, 500, 502, 503 or 504 have the code
`network_transient`. Any other HTTP status has the code `registry_error`, which is not transient.
It includes a 404 for the gallery manifest. A missing signature is `unsigned`.

## Last-good cache

After a gallery passes every check, the client stores the manifest, the envelope, the index
bytes, the gallery digest, the policy hash and the time. They are stored under
`<cache root>/<policy hash>/last-good.json`. The cache root is `--cache-dir`, or by default
`$ORVLET_STORAGE_DIR/model-gallery-cache` (normally `~/.orvlet/model-gallery-cache`). The write
replaces the file atomically. The client never deletes cache files. It never writes a gallery
that did not verify.

The cache is read only when the live fetch fails with `network_transient`. Then:

- the cache must be under the current policy hash, so a policy with other keys, revocations or
  registry settings never sees it;
- the policy must still be valid (`notAfter`);
- when `reference` is a digest, the cached digest must be that digest;
- the stored manifest, envelope and index are verified again under the current policy, with
  every check in the table above (tampering with the cache file is caught the same way).

When all of these hold, the result says `source: "last-good-cache"`. It names the cached digest
and the transient error. In every other case the command fails. A signature, identity, digest,
revocation or policy failure from the registry never falls back to the cache, even when a valid
cache exists.

## Pulling an entry

`orvlet gallery pull <name> --policy <file> --dest <models dir>` verifies the gallery (with the
cache rule above) and resolves `<name>`. Then it fetches the entry's model manifest by digest and
checks that the manifest digest, the model repository and each blob digest are not revoked. It
streams each blob into a staging folder inside `--dest`, hashing as it goes. A blob that does not
match its digest or size stops the pull. The pull then deletes its own staging folder and
installs nothing. Only after every file has verified does it rename the staging folder to
`<dest>/<name>/` (for example `<dest>/acme/qwen3-0.6b/Qwen3-0.6B-Q4_K_M.gguf`). That is the
`orvlet/<name>/<file>` model ID layout the Orvlet Engine uses. An existing destination is never
overwritten or merged. The pull writes a `.orvlet-gallery.json` record next to the files. The
record holds the gallery digest, the entry, the policy hash and the file digests. The engine
ignores this record, and it gives no loading authority.

Pulling blobs always needs the network. The cache can resolve an entry, but it cannot provide its
files.

## Commands

```
orvlet gallery verify --policy <file> [--cache-dir <dir>] [--json]
orvlet gallery list   --policy <file> [--cache-dir <dir>] [--json]
orvlet gallery pull <name> --policy <file> --dest <dir> [--cache-dir <dir>] [--json]
orvlet gallery sign --key <private.pem> --identity <text> --registry <host[:port]> \
                    --repository <name> --manifest-digest <sha256:...> [--issued-at <iso>]
```

`sign` is the publisher's local step. It prints an envelope for the publisher to push as the
signature artifact. It reads a PKCS#8 Ed25519 private key, such as one made by
`node packages/desktop/scripts/model-artifact-signature.mjs keygen`. It never contacts a
registry. Exit codes: 0 verified, 1 refused, 2 usage.

## Limits

- This is not Sigstore keyless verification. It has no Fulcio certificates, Rekor transparency
  log or OIDC identities, because those need network services outside the caller's policy.
  Publisher identity means the identity string that the publisher's key signed, and the caller
  accepts it by putting that key in the policy.
- Revocation is only the caller's policy. There is no online revocation feed.
- Anonymous registries only; registry authentication is not implemented.
- There is no Library UI or desktop service for galleries. Installed files then follow the
  normal model library and signature rules.
