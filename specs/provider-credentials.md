# Provider credential storage

## Ownership and public contract

The personal provider repository is the single owner of provider configuration writes and migrations. It accepts an asynchronous `ProviderCredentialStore` with `load`, `save`, and `delete` operations. Desktop composition supplies an OS-backed implementation or, when the user chose or allowed it, the passphrase-protected encrypted file below; an unavailable secure store must reject secret writes. The provider packages do not derive encryption keys, access Electron, or choose an alternative storage backend.

The provider file stores an opaque `access.credentialRef`, `access.hasApiKey`, and `api.headerNames`. API-key values and every custom header value belong to a versioned credential payload bound to one provider ID. `apiKey` and `headers` remain readable migration fields and transient write inputs, but repository results, settings views, and saved provider JSON must not contain them. General configuration reads never decrypt stored credentials. Only the selected provider's request path loads and validates its credential payload.

Endpoint URLs reject embedded user information and query parameters named `api-key`, `api_key`, `key`, `token`, `access_token`, `auth`, `authorization`, `password`, `secret`, `sig`, or `signature` (case-insensitive, with hyphen/underscore spelling variants). Put these credentials in the API-key field or custom headers instead. Validation covers incomplete endpoint drafts, emits no endpoint value in errors, and preserves a legacy file unchanged when it contains such credentials. Ordinary parameters such as `api-version` remain supported. This detects supported credential fields and common URL authentication forms; it does not claim to identify every conceivable secret embedded in arbitrary user-defined text.

A provider may instead name a credential source (`access.credentialSource`: an API key helper command, AWS credentials or Google Application Default Credentials; `specs/cloud-provider-credentials.md`). The source's configuration (argv, region, profile name, file path) is not secret and is stored in the provider file; what it produces is resolved per request by the owning Host, cached in memory only and never written anywhere. AWS keys the user pastes are the one stored form: they are saved as the provider's API key credential through the write order below.

A provider may hold a pool of additional API keys (`specs/credential-pools.md`). Their values are part of the same credential payload (`poolKeys`), and the provider file keeps only `access.keyPool` metadata: the strategy, opaque key ids and optional four-character hints. The write order below applies to pool keys unchanged.

## Write and migration ordering

1. Acquire the existing personal-file lock and read the current configuration.
2. Validate the entire intended configuration before creating a credential record.
3. If secret fields changed, load the previous payload only when needed to retain its other fields. Bind the payload to the same provider ID and create a new random reference; never overwrite the previous reference.
4. Save the new credential payload and verify a round-trip read before atomically replacing provider JSON with the new reference and presence metadata.
5. Publish the new configuration revision only after the provider file commits. Retain the previous credential record so a failed provider-file write or rollback still has its secret. Unreferenced encrypted records may be collected only by a separate explicit recovery-aware policy. The repository's post-commit collection is that policy: once the new provider file is durably committed, it deletes every credential record the previous file referenced — account entries and the provider's primary reference alike — that the committed file no longer references, so an explicit Remove key and a key replacement do not leave the old secret on disk. Collection runs only after a successful commit, and a failed deletion leaves an unreferenced record instead of failing the write.

Legacy plaintext keys and headers follow the same transaction when the personal file is read or imported (the CLI imports its own legacy model config once; the desktop no longer imports the ZCode-era `v2/config.json` provider section, which stays inert on disk). A failed secure write, readback, or provider-file replacement leaves the original file and unrelated provider/model/default settings intact. An interrupted first import retains its original source. Existing legacy source files are retained as migration recovery data and require a separate lossless cleanup policy before they can be described as secret-free.

When a fully validated legacy configuration cannot complete credential migration, the repository may publish a redacted, read-only snapshot with explicit pending-migration metadata. It retains every provider, model, order and default selection, removes all raw keys and headers, and gives each affected provider an actionable credential-migration issue. Affected providers, including authenticated loopback endpoints, cannot enter the inference registry. No reference or saved-credential readiness is fabricated. Unaffected keyless local providers remain usable, and general settings, projects and workspaces do not depend on secure-storage availability.

The original file remains the only writable source of truth. Every mutation reads it again under its existing lock and must complete migration before applying its transform; pending snapshots are never persisted or used to overwrite the original. While migration remains blocked, mutations reject with a safe unlock-and-retry error. Repository polling and the existing settings Refresh action retry migration, and successful migration replaces the pending projection through the normal revision/change path in the same runtime. Invalid/unknown configurations, retired account-access records and credential-bearing URLs retain their existing rejection rules; they are not projected as a valid pending snapshot.

The optional `ProviderConfigLayerSnapshot.credentialMigration` contract carries only affected provider IDs and safe guidance. `ProviderConfigService` passes that fact to the resolver, which owns registry exclusion and provider issues; the settings facade exposes the same guidance as `readOnlyReason`. The renderer displays it through the existing settings view and Refresh flow. A missing ciphertext record for an already saved reference does not trigger legacy migration or a file rewrite: general reads remain secret-free and usable, and only the selected provider's authentication request fails.

A personal file containing an unsupported retired account-access record is preserved and rejected before normalization. Dropping that record and rewriting the file would erase credentials the new access schema cannot interpret. Such records need an explicit lossless conversion before that file can be edited.

Omitting a secret field means preserve it. An explicit empty/null API key removes only the key; an explicit empty/null header map removes only the headers. Metadata-only edits keep the reference and do not read the credential store. Clearing or replacing one secret must preserve the other secret fields.

## Credential store backend (row 1748)

The user chooses where provider API keys, custom header values and MCP OAuth records are encrypted: `credentialStore` in `{dataBaseDir}/.orvlet/v2/credential-store.json` (`{"backend":"keychain"|"encrypted-file"|"auto"}`), overridden by `ORVLET_CREDENTIAL_STORE`. The file holds no secret. An absent or invalid value means `auto`.

- `keychain`: the OS store only (Electron `safeStorage` on the desktop, the macOS login Keychain for the standalone CLI). Unavailable means writes are rejected, as before.
- `encrypted-file`: a random 256-bit key wrapped with a user passphrase (scrypt, then AES-256-GCM) in `{dataBaseDir}/.orvlet/v2/credential-key.enc.json` (mode 0600). The passphrase comes from `ORVLET_CREDENTIAL_PASSPHRASE` or the file named by `ORVLET_CREDENTIAL_PASSPHRASE_FILE`; it is never stored, logged or derived from machine data. Without a passphrase, or with a wrong one, the store is unavailable and writes are rejected: nothing is written in plaintext.
- `auto`: the OS store when it is available, otherwise the encrypted file when a passphrase is supplied, otherwise unavailable.

Encrypted-file records on the desktop carry the prefix `ef1:` so `auto` reads records from either store; a record whose store is not usable reads as unavailable and is never returned as a secret. Secrets never sit in plain-text config under any backend. Implementation: `packages/shared/src/node/credentialKeyFile.ts`. Verification: `tests/credential-store-backend-row1748.test.ts`, which uses temporary folders and the test Keychain stand-in only.

## Settings and runtime boundary

Saved keys are represented by presence text and an empty replacement input. The input never displays a mask as if it were a key. Editing another setting leaves the saved key intact; replacement sends only the newly entered value, and an explicit Remove action clears it. A completed save clears the submitted draft only if it has not changed since that save began.

Provider completeness accepts a nonempty transient API key or custom header map, or a valid saved credential reference accompanied by API-key or custom-header presence metadata. Presence metadata without a reference does not configure cloud authentication. Header-only cloud providers remain selectable after their values move into secure storage. Completeness and registry selection never load credentials: the selected inference request must still resolve the reference on its owning host, validate its provider binding, and fail before network I/O when that credential is unavailable. Keyless loopback OpenAI-compatible providers retain their existing exception.

Opaque references are local to the host-owned store. Copying a provider file to a remote host does not copy, authorize, or make its credentials available; a selected request fails when its reference is missing or belongs to a different provider. Keyless local providers require no store capability.

When a remote workspace connects, the Host copies the personal provider file to the remote host. Providers whose base URL is this Mac's loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) are left out of that copy, together with the model rules, order entries, default model and role defaults that refer to them: on the remote host the same address names the remote machine. The copy adds and updates; it never deletes a provider that exists only on the remote host (decided 2026-10-18, row 1411). Each provider in the copy replaces the remote's provider with the same id, together with its order entry and model rules. A provider only the remote has stays, with its own order entry (after the copy's order) and its own model rules. The copy's default model and role defaults win; where the copy has none (for example because the desktop's default is a loopback model server, which is left out), the remote keeps its own default and role defaults while their provider is still configured. So a remote host with its own model server on its own `127.0.0.1` keeps it as the remote agent's model (`mergeWithRemoteOnlyProviders`, `packages/services/src/model-provider/providerProvisioningTarget.ts`). After the copy, a default model or role default that the remote registry cannot serve (its provider or model is not there, for example one inherited from a built-in local template) is removed on the remote instead of failing the sync, so the connection completes and the user chooses a model there; a selection that only lacks a reasoning level is servable, since the effective selection normalizes the level. Providers themselves are never removed by this step. When nothing is left to copy (the personal file has no providers, or only loopback ones), the remote host's provider file is left untouched instead of being replaced by an empty copy, so a remote host or runner with its own providers keeps them (`tests/provider-provisioning-local-models.test.ts`).

The remote Host picks up its provider file when it changes: the personal provider repository polls the file (every second by default) and a changed revision refreshes the provider registry, so a provider added on the remote host after the connection is available without restarting the remote server. A file that contains plaintext credential values is first normalized under the file lock, moving them into that host's credential store, before its snapshot is published; a keyless loopback provider needs no store. Verification: `tests/provider-provisioning-remote-only.row1411.test.ts` (merge rules, servable defaults, a real provider runtime applying a desktop copy onto a remote with its own loopback provider, and an edit of the remote file reaching the running registry).

## Verification

Synthetic tests cover API-key and custom-header secrecy in files and general reads, settings projection, keyless operation without a store, save/readback failures, failed file commits, legacy migration and retry, mixed local/cloud startup through service RPC, pending snapshot mutation rejection and same-runtime recovery, metadata-only edits without decryption, partial removal/replacement, provider binding, and absent references on another host. UI draft tests cover preserve, replace, explicit remove, and stale completion semantics. Real OS-backed storage and packaged inference remain separate acceptance gates.

## Opt-in Secure Enclave wrapping on macOS

Setting `ORVLET_SECURE_ENCLAVE_WRAP_CREDENTIALS=1` on desktop launch enables an additional
wrapper for new local provider credentials using the OS credential backend. The opt-in writer
wraps the existing safeStorage ciphertext in a versioned envelope. It generates a P-256 Secure
Enclave key with user presence and device-only accessibility, using ephemeral P-256 ECDH,
HKDF-SHA256 and AES-GCM. Opening the envelope on the same Mac requires the enclave operation and
then the existing safeStorage decryption. A failed hardware write preserves the previous record.
Legacy safeStorage and encrypted-file records still open directly. Disabling the opt-in stops
new wrapping, and wrapped entries still open through the helper. Wrapped copies require the
original Mac and OS credential store. No existing record is automatically migrated.

Setting `ORVLET_SECURE_ENCLAVE_OWNER_PROOF=1` requests an additional local challenge signature
using a user-presence Secure Enclave P-256 signing key after device-owner authentication for
high-risk approvals and desktop Settings pairing. Main admits only a successful local
verification when opted in. It reports disabled, unavailable, failed, or locally verified.
The ephemeral signature proves that the local operation succeeded. It supplies no certificate,
stable device identity or remotely verifiable Apple attestation.
