# Signed receipts for task bundles

A version-1 task bundle may carry an optional receipt. Legacy bundles still parse without one;
imported receipts remain inert data and confer no identity, settings or tool permissions.

## Authoritative export

The owning workspace agent alone signs a transcript-and-diff commitment. The renderer builds the
normal redacted preview and submits its digest through `IOrvletAgentService`. A caller digest is a
comparison value, never the authority for signing. The agent requires the exact active session and
workspace identity (`workspaceIdentity?.trim() || workspacePath`), including its remote session
routing, a durable session store, and a settled saved task. Temporary tasks, disabled history,
in-flight turns, missing persisted sessions or unavailable transcript materialization fail closed.

The agent reads full history through the existing V4 rowsRange gateway. That gateway hydrates from
authoritative stored messages and parts through the existing persisted materialization path, not
from eventStore alone. The renderer's preview reads the same full rowsRange history rather than the
displayed projection window, whose optimistic rows can make the digest differ. If the owning agent
rebuilds its canonical projection while a preview is being signed, the renderer requests a bounded
fresh preview instead of signing stale rows or retrying without limit. A shared pure selection function supplies both UI and agent with the same
real-user/assistant/tool/subagent entries, private-shell exclusion, relative paths, redaction and
file-change summary. The signer independently recomputes a versioned canonical tuple digest over
those exported entries and fileChanges; title, settings, source labels and export time are outside
the commitment. It refuses a mismatch rather than signing arbitrary caller content.

All pages must have the same log epoch, sequence and revision and stay within the bundle limits.
After audit verification and the existing Host key request, the same active record, identity and
transcript stamp must still match. The final projection stamp is read after the last awaited
persisted-transcript read. With the software Ed25519 key no further await separates this
stamp/current-owner fence from the synchronous signature. With a Secure Enclave key
(`audit-log-secure-enclave-v153.md`) the Host signs asynchronously, so the fence is checked again
after the signature arrives and the signature is discarded (fresh preview required) when anything
changed. Changed, replaced, unavailable or oversized state requires a fresh preview; no
partial history, truncated commitment or stale signature is returned. No second transcript owner,
accepted queue or persistent cache is introduced.

The existing Host audit signer is obtained over the private stdio protocol. Its public key (Ed25519,
or Secure Enclave P-256 with receipt `algorithm: "ecdsa-p256-sha256"`) must match the stored audit key and every included signed audit entry. Private signing material never
reaches the renderer. The bounded excerpt includes only sequence/hash/key/signature tuples selected
for this session, with a hash of the session identity; raw audit inputs and workspace paths are not
exported. Missing signer, missing session audit entries, invalid audit chain/signature or a key
mismatch blocks the signed bundle. The UI preview is exactly the bundle Save writes. Preview and Save eligibility also bind to the
current signing-service object; replacing that service immediately invalidates the previous signed
preview, including while a replacement signature is pending; an unavailable
signer cannot silently turn a requested signed export into an unsigned success.

## Offline verification

`orvlet audit verify --bundle <path> --public-key <base64 SPKI DER>` reads an explicitly selected file
within the normal bundle byte bound, validates the bundle/receipt schemas, recomputes the canonical
transcript-and-diff digest, verifies the ordered audit excerpt signatures and verifies the receipt
signature with the caller-pinned key (Ed25519 or P-256, by the receipt's `algorithm`). Missing pin, unsigned bundle, wrong key, malformed or
changed data fails. Verification does not open a session store, start a model, contact a service or
alter the file.

Success proves that the pinned machine key signed this exported transcript-and-diff projection of
its owning saved task and the selected audit hashes, and that those fields were not modified. It is
not third-party attestation, a full audit-chain/Host-anchor proof, proof of semantic correctness or
proof that the machine/key was never compromised. Settings retains full audit-chain/anchor checking.

## Verification and delivery boundary

Deterministic tests cover forged digests, wrong workspace/remote identity, changed pages, replacement
or transcript mutation during a Host key wait, missing signing/audit state, redaction/private rows,
wrong pins, changed transcript/diff and inert legacy imports. Qualification additionally uses a real
temporary SQLite message/part store, cold V4 materialization after close/reopen, the public protocol
signing operation and actual offline CLI verification. Synthetic keys are process-local test material;
no credential store is read or changed. Mounted export tests cover preview/save and stale owners.
Real Electron/native Save picker and remote-network acceptance remain separately recorded; source
tests never claim those checks ran.

## Executed (2026-10-30)

- `lane.sh app w96 -- node --import tsx tests/fixtures/agent-attestation-real-app.row1023.mjs`:
  5/5 checks in the source Electron app with a disposable profile and scripted loopback model
  (two approved Bash actions, signed Task bundle preview and save, Settings audit key copy,
  `orvlet audit verify` exit 0, changed signature exit 2, wrong key exit 2). Receipt
  `docs/parity-workstreams/receipts/w96-20261030/1023/`.
- `packages/ui/test/taskBundleSignedReceiptRow1023.test.tsx` and
  `conversationExportDialog.test.tsx`: 11/11 pass.
- Not run: the packaged/installed app and a real model turn; neither changes the signing path.
