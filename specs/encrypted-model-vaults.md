# Encrypted model vaults

## Goal

On macOS, let a user keep private model weights (typically fine-tuned weights or adapters) in an opt-in AES-256 encrypted APFS sparse disk image that opens only after Touch ID or the Mac account password. Orvlet uses Apple's disk-image encryption, LocalAuthentication and the Secure Enclave; it implements no cipher of its own for the weights. Weights are plaintext in the Orvlet Engine's memory while a model from a vault is loaded, and plaintext to any process of this user while the vault is unlocked (like any mounted volume).

## Keys

- Each vault has a random 256-bit passphrase (base64) that encrypts its disk image (`diskutil image create blank --encrypt`, AES-256, APFS, sparsebundle). The passphrase exists only inside the vault helper's memory and on `diskutil`/`hdiutil` stdin; it is never in a file, argument, log, IPC message or the renderer.
- The passphrase is sealed to a Secure Enclave P-256 key-agreement key created with `.privateKeyUsage` and `.userPresence` (ECIES: ephemeral P-256 key agreement, HKDF-SHA256 bound to both public keys and the vault ID, AES-256-GCM with every envelope field as additional data). The envelope file `<vault id>.envelope.json` (mode 0600) holds the Secure Enclave's opaque wrapped key blob, the public keys and the sealed passphrase. The blob is usable only by this Mac's Secure Enclave, so a copied vault plus envelope cannot be opened on another Mac.
- No Keychain item is created. Nothing remains in the Keychain after a vault, or a test, is created.
- Test-only keys: `orvlet-model-vault-testkit` (built from the same package, never packaged; the build script copies only `orvlet-model-vault`) creates real Secure Enclave keys without the user-presence flag and a scripted authenticator, so automated tests run on real hardware with no prompt. Secure Enclave keys made by CryptoKit are not persisted by the system: the key exists only as the blob in the test's envelope file and disappears when the test deletes its scratch folder. `ORVLET_MODEL_VAULT_TESTKIT_KEYS=software` uses software keys where no Secure Enclave exists.

## Authentication

- Every create, unlock and key rotation first evaluates LocalAuthentication `.deviceOwnerAuthentication` (Touch ID, Apple Watch or the Mac account password) in the helper process, then hands that evaluated `LAContext` to the Secure Enclave key operation. The Secure Enclave itself enforces user presence: without that context in the same process, the key cannot be used. A separate helper's authentication result (for example the app lock helper) therefore cannot authorize vault keys and is not used.
- Denied, cancelled or unavailable authentication leaves the vault locked and creates nothing. Lock, eject and availability need no authentication; they only remove access or report facts.

## Ownership and flow

- The desktop Main process owns vault metadata, the helper processes and mount state (`encryptedModelVaults.ts`, `encryptedModelVaultMain.ts`). The renderer receives sanitized summaries (ID, image path, state, mount path) through `IPlatformService` and sends typed commands with vault IDs or a selected folder only.
- Helper: `packages/desktop/native/model-vault`, shipped as `Contents/Resources/model-vault/orvlet-model-vault`. One JSON request on stdin, one JSON answer on stdout with stable codes; operations `availability`, `create`, `unlock`, `rotate`, `detach`, `attached`, `isEncrypted`.
- **Settings → Model library → Library tab → Encrypted model vaults → Create encrypted vault…** (the card sits with the library folders, on the Library tab only) asks for a parent folder, then the helper authenticates, creates the key, envelope and a 1 TB sparse (lazily allocated) image named `Orvlet Private Models <id>.sparsebundle`, and attaches it with `--nobrowse` and `nosuid,nodev,noexec` at `<settings dir>/model-vaults/mounts/<id>`. The volume gets `.metadata_never_index`. Main publishes the metadata (`<settings dir>/model-vaults/vaults.json`, ID, image path, creation time; no secret) only after the helper succeeds. If the helper fails it removes what it created; if saving metadata fails Main ejects and removes the new image and envelope.
- Each app run starts with every vault locked. **Unlock** authenticates and attaches; Main first ejects any attachment of that image left behind by a crashed run and never scans it.
- Unlocked vault mount paths join Orvlet Engine's read-only model-library folders (after the saved folders, within the 32-folder limit) for that run only, and Main reconfigures the engine. Library discovery never creates, deletes or modifies files in the vault.
- **Lock** stops the Orvlet Engine (it starts again on the next model request) so no vault file stays open, then ejects the vault and reconfigures the engine without its folder. If the eject fails the vault stays unlocked and the error is shown.
- **Quit**: if any vault is mounted, Main stops the engine (also one that would otherwise be kept running after quit) before ejecting every mounted vault, then disposes the engine as usual. An engine stop failure leaves vaults mounted rather than ejecting files in use; eject failures are logged. The image, envelope and metadata are always preserved.

## Lifecycle and failure behavior

- Missing images, a missing or changed envelope, another Mac's envelope, denied or unavailable authentication, mount conflicts and eject errors remain locked/error states with an English message; Orvlet never scans a stale mount point as vault content.
- A vault stays registered. **Rotate key…** is available for a locked vault on the Library tab.
  The user confirms the vault image, then authenticates through the helper. Main serializes the
  operation with the other vault commands, refuses a mounted vault, and ejects any stale
  attachment before asking the helper to rotate. Rotation replaces the wrapping key and disk
  passphrase while preserving the image contents. The vault stays locked throughout.
- An interrupted or uncertain rotation keeps the pending envelope. A second rotation refuses
  while that envelope exists. A successful unlock with the old passphrase discards the unused
  pending envelope. If only the pending passphrase opens the image, unlock promotes the pending
  envelope as before. If that promotion fails, the helper attempts to eject the attachment and
  reports the recovery error.
- macOS only. Other platforms do not offer the section.

## Acceptance

- Swift tests (`swift test` in `native/model-vault`) cover the envelope format and tampering, real Secure Enclave keys without presence, real AES-256 APFS images (no plaintext marker in the bands, wrong passphrase refused), create/unlock/rotate, denied/unavailable authentication creating nothing, foreign/tampered envelopes and interrupted rotation.
- TypeScript tests cover the manager with a fake helper (metadata without secrets, restart reconstruction as locked, denied authentication, metadata rollback, engine-stop-before-eject on lock and quit, eject failure and corrupt metadata) and the real test-kit helper end to end (create, detach, restart, unlock, lock, cleanup).
- macOS acceptance with the production helper needs the owner: create a vault after a real Touch ID or password sheet, inspect its encryption, place a fixture model, discover and load it through the actual Orvlet Engine, lock, quit, relaunch, see it locked, refuse access after a cancelled sheet, unlock again and find the model and data intact.
- Executed 2026-10-10 (row 1145 receipt): Swift 9/9; TypeScript fake-helper 13/13; real test-kit end to end 1/1; repository typecheck, targeted lint and architecture check clean; Electron acceptance in test-kit mode PASS (create, inference from the vault, load, lock while loaded, unlock, quit, restart locked, cancelled, unavailable, tampered envelope, unlock with data intact, quit; no secret material in logs, no stray mounts).
- Not run: the owner-present run with the production helper and real Touch ID / password sheets; packaged-app checks.
- Not part of this feature: encrypting loaded model memory, remote vaults, vault deletion, or claiming that the Secure Enclave decrypts weights (it only unwraps the image passphrase).
