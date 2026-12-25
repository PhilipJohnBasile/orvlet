# Hardware-backed audit-log signing

This specification extends `audit-log.md` for Hosts that can use a macOS Secure Enclave. It does
not change the audit event set, hash-chain fields, workspace routing, transcript privacy, or the
rule that a failed append never stops a tool.

## Owner decision (2026-10-17, ledger row 1291)

Row 1291 asks for "a local hardware-backed Ed25519 signature" on every tool execution and approval
decision. The Secure Enclave cannot hold Ed25519 keys; it signs only with NIST P-256. The owner
decided on 2026-10-17 that a signature by a non-exportable Secure Enclave P-256 key satisfies the
row's "hardware-backed Ed25519" criterion. Orvlet therefore signs with ECDSA P-256 when the Secure
Enclave is usable and keeps the software Ed25519 key only as a clearly reported fallback. Nothing in
the UI or documentation calls a Secure Enclave signature "Ed25519".

## Signing backend and ownership

The Host on the machine that owns the session store owns the signing key and performs every
Secure Enclave signature. A renderer or agent never receives a hardware key or its key blob.

- **The helper.** `packages/desktop/native/audit-signing/main.swift`, built by
  `pnpm --filter @orvlet/desktop prepare:audit-signing` into
  `packages/desktop/resources/audit-signing/orvlet-audit-signing` and packaged as
  `Resources/audit-signing/orvlet-audit-signing` (signed with the app). Main passes its path to each
  Host in `ORVLET_AUDIT_SIGNING_HELPER_PATH` (computed without I/O). The helper reads one JSON request
  on stdin and writes one JSON answer: `create` makes a new key; `sign` takes the key blob and a
  32-byte entry hash. It never returns private key material.
- **The key.** `create` makes a CryptoKit `SecureEnclave.P256.Signing.PrivateKey` with access
  control `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` + `privateKeyUsage`. The private key is
  generated inside the Secure Enclave and cannot be exported. The helper returns the public key
  (X9.63) and the key's `dataRepresentation`: an opaque blob that only this Mac's Secure Enclave can
  turn back into a usable key. It is not the private key, and it is useless on another Mac. No
  Keychain item is created and the key needs no user presence, so neither creating nor using it
  shows a Keychain, Touch ID or password prompt: an audit entry is written for every tool call and
  must never interrupt one.
- **Storage.** The Host keeps `{ version, keyId, publicKey (SPKI DER), keyBlob, retired[] }` in its
  credential store under `storage:audit-signing-hardware-key` (sealed like the software key, in the
  protected `storage:` namespace; `services/src/audit/auditSigningKey.ts`).
- **Agent side.** The agent asks its Host for the key once (`interaction/requestAuditSigningKey`).
  For a Secure Enclave key the answer is `{ ok, backend: "secure-enclave-p256", keyId, publicKey,
  retiredKeys }`, public material only. For each signed entry the agent sends `{ requestId, keyId,
  hash }` to its Host (`interaction/signAuditHash`). The Host accepts only the active key id and a
  64-hex-character hash, runs the helper, checks the returned signature against the active public key
  and returns `{ ok, signature }`. Remote workspaces use the remote Host's key and helper.
- **Signature.** ASN.1 DER ECDSA P-256 over SHA-256 of the 32 entry-hash bytes, base64. Verification
  picks the algorithm from the public key type (Ed25519: pure Ed25519 over the hash bytes; EC P-256:
  ECDSA with SHA-256). `keyId` is computed the same way for both (first 16 hex characters of SHA-256
  of the SPKI DER).
- **Appending without holding the write lock.** The store's busy timeout is short, so the agent never
  waits for the Host inside a SQLite transaction. It reads the head, computes the entry hash, obtains
  the signature, then in an immediate transaction re-reads the head: when it is unchanged the signed
  entry is inserted and committed; when another process appended meanwhile, it starts over. After
  eight lost races the entry is never dropped: it is appended chained but unsigned, the append
  returns `unsignedReason` ("The audit log kept changing while this entry was being signed …"), the
  agent logs it and reports it as `signingNotice` until a signature succeeds again, and strict
  verification fails at that entry, so the gap is visible. The software Ed25519 key keeps signing
  inside the transaction as before.

## Choosing the backend, fallback and refusal

The Host decides on first use, from the native operation itself, never from the OS name, a model
string, configuration, or the mere existence of the helper file.

1. **A Secure Enclave key is stored.** It is the active key. Every new entry is signed by it.
2. **No Secure Enclave key is stored and `create` succeeds.** The new key becomes active (see Key
   rotation for an existing software key).
3. **No Secure Enclave key is stored and the helper is unavailable** (not in this installation, not
   macOS, no Secure Enclave, or the helper failed). The Host keeps or creates the software Ed25519
   key. This is never silent: the key answer carries `backend: "software-ed25519"` and a
   `notice` naming the reason, `audit/list` and `audit/verify` return `signingBackend` and
   `signingNotice`, and Settings → Audit log shows "Software key (not hardware-backed): <reason>".
   The next Host start tries the Secure Enclave again.
4. **A Secure Enclave key is stored but signing fails** (the helper is missing or fails, the Enclave
   refuses the blob). The Host refuses to sign. It never falls back to the software key and never
   creates a replacement key. The agent writes the entry chained but unsigned (the record is kept),
   logs `audit_log.sign_failed`, and returns `signingNotice` ("Secure Enclave signing is unavailable
   on this host: … New entries are not signed.") until a signature succeeds again. Strict
   verification then fails at that entry, so the gap is visible. The public key stays known, so older
   entries still verify.

## One key for every window

Every window has its own Host, and all of them share one credential store. Creating (or rotating
to) a key happens only under a cross-process lock (`auditSigningKeyFileLock`: a lock file next to
the credential store, `credentials.json.audit-signing-key.lock`, held at most 30 seconds). Under the
lock the Host reads the record again: when another Host stored a key meanwhile it adopts that key
and creates none; otherwise it creates the key, saves it and releases the lock. So all Hosts use the
stored key and no Host ever signs with a key that is stored nowhere. Without a file lock (tests) the
stores of one credential object share an in-process lock.

## A damaged key record

A hardware key record that is present but unusable (it does not parse, or a field is wrong, for
example a lost key blob) is not treated as absent:

- The public keys that still check out (its retired keys, then its own public key when it is a
  P-256 key matching its key id) are salvaged and stay trusted as retired keys, oldest first.
- When the helper creates a new key, the damaged record is first kept under
  `storage:audit-signing-hardware-key:damaged:<content hash>`, then the new record (retired = the
  salvaged keys, then a stored software key) replaces it. The key answer carries a `notice` (also for
  a Secure Enclave key, public material only), shown as the signing notice until the Host restarts:
  "The stored Secure Enclave key record was damaged. Its public key (<id>) is kept, so entries it
  signed still verify; a copy of the damaged record is kept in the credential store. A new Secure
  Enclave key (<id>) signs new entries." When nothing could be read the notice says so: entries
  signed by the earlier key no longer verify on this host.
- When the helper cannot create a key, the Host uses the software key (as in case 3 above) with the
  salvaged keys as its retired keys, the damaged record is left in place, and the notice names both:
  the damaged record and why the Secure Enclave could not be used. The next start tries again.

## Key rotation

When a Secure Enclave key is created while a software Ed25519 key is stored, the Host retires the
software key: its public key is put first in the new record's `retired` list (oldest first, at most
16), the Secure Enclave record is saved, and the software private key is deleted from the credential
store. Existing log rows keep their original key id and signature; nothing is rewritten. Rotation
happens under the key-creation lock (see One key for every window).

Verification trusts the active key and the retired keys, in that order of age. Strict verification
additionally requires the key order never to go backwards: an entry signed with a retired key after
an entry signed with a newer key fails ("Entry N is signed with a retired key … after it was
replaced"), so a copy of a retired key cannot append to the log after the rotation. The Host's
anchor accepts a head signed with the active key, keeps an anchor signed by a retired key as valid
until a newer head arrives, and an older head still never replaces a newer one.

`orvlet audit verify --public-key` may be given several times, oldest key first (Settings → Audit
log → Copy public key copies the active key; Export includes the retired ones).

## Signed task receipts

A task export receipt (`specs/task-bundle-signed-receipts-v153-row-1023.md`) is signed with the same active key.
With a Secure Enclave key its `algorithm` is `ecdsa-p256-sha256` and its signature is ECDSA P-256
(via `interaction/signAuditHash`) over SHA-256 of SHA-256 of the receipt payload, so the Host still
signs only 32-byte digests; verification accepts either algorithm with the pinned public key.

## Security and limits

The Secure Enclave protects the private key from extraction and from use on another Mac. It does
not prove that a particular person approved a tool; this feature adds no Touch ID prompt or
authorization, and approval decisions remain the runtime's. A process running as the user that
reads the key blob from Orvlet's credential file (sealed with the Keychain-held Safe Storage key) or
reaches the running Host can still have entries signed on this Mac, and the audit log and local
anchor keep every limit in `audit-log.md`: a same-user process can alter the database and credential
files, and restoring older copies can hide later changes. What changes is that signatures can no
longer be forged off this Mac or after the key is gone. The signing request contains only a request
id, key id and entry hash; no tool input, output, credential or transcript text is sent.

The plain CLI without a Host keeps appending unsigned entries; strict verification rejects them. No
Secure Enclave hardware is required to open the desktop or run tools.

## Acceptance

- `tests/audit-log-secure-enclave.row1291.test.ts` (fake helper): a Secure Enclave key is created
  and only public material reaches the agent; every entry is signed through the Host and strict
  verification passes; an existing software key is retired (public key kept, private key deleted);
  a missing helper without a stored hardware key falls back to the software key with a notice; a
  failing helper with a stored hardware key refuses to sign (no software key is created); a wrong
  key id or malformed hash is refused; the anchor accepts a P-256 head and an anchor signed by the
  retired key.
- `tests/audit-log-secure-enclave-hardening.row1291.test.ts`: two Host stores sharing one
  credential store, and three separate processes sharing one credential file through
  `auditSigningKeyFileLock`, create keys at the same moment and all use the one stored key (only
  one is created in process); a damaged record keeps its public key as retired, is backed up, and
  the notice says what happened; an unreadable record is backed up and the notice says older entries
  no longer verify; a damaged record with a failing helper falls back to the software key with both
  reasons and is replaced on the next start with both old keys retired in order.
- `packages/services/test/auditLogHostSecureEnclave.test.ts` (built CLI): the agent gets only public
  keys and verifies a rotated, Secure Enclave-signed log.
- `apps/orvlet-cli/packages/adapters/test/audit-log-continuity.test.ts`: an entry whose head race is
  lost eight times is stored once, unsigned, at the head, with the reason; strict verification
  lists an unsigned entry and, after it, a changed entry and a removed entry (every problem, in
  order, with the count), and non-strict verification still reports the later changes.
- `apps/orvlet-cli/packages/adapters/test/audit-log-p256.test.ts`: a real store with a remote
  (async) P-256 signer: approval and execution entries verify; a changed entry, a wrong signature,
  a removed entry and an entry by another key fail; a concurrent append from a second store
  connection between hashing and insert is retried, keeping one linear chain.
- `tests/audit-log-secure-enclave.row1291.test.ts` has a real-helper case, run only with
  `ORVLET_AUDIT_SECURE_ENCLAVE_REAL=1` and the built helper: it creates a real Secure Enclave key (no
  prompt), signs an approval and an execution entry through the Host's store, verifies the chain
  strictly with the public key, checks that the blob is not a P-256 private key, and that a changed
  hash fails. Unit tests with fake helpers do not establish the hardware gate on their own.
