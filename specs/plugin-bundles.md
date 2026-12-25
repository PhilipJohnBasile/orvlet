# Plugin bundles: export, share and import signed plugin files

A user can export installed user plugins to one signed file, pass it on however they like, and
import such a file on another Mac. Orvlet runs no plugin exchange service; the file is the only
carrier and nothing is uploaded.

## Format (`.orvletplugin`)

- A small envelope around the existing plugin sync archive
  (`packages/services/src/plugin-sync/pluginSyncArchive.ts`, a gzip-compressed tar with the same
  entries and `.orvlet-plugin-sync.json` metadata as remote plugin sync): the 8 bytes `ORVLETPB`, one
  version byte (1), a big-endian 32-bit length, the signature JSON of that length, then the archive.
- The signature JSON is `{ version: 1, algorithm: "ed25519", publicKey: <base64 SPKI DER>,
  fingerprint: <first 16 bytes of SHA-256(publicKey) as colon-separated hex>, contentDigest:
  <SHA-256 hex of the archive bytes>, signature: <base64>, signedAt }`. The signature is Ed25519
  over the UTF-8 bytes of `orvlet-plugin-bundle:v1:<contentDigest>`. Changing, adding or removing any
  byte of the archive, or swapping the public key, breaks it.

## Signing key

- Generated with `node:crypto` (`generateKeyPairSync("ed25519")`) the first time the user exports a
  bundle, on the Host. The private key is stored only in the Host's OS-backed credential service
  under `plugin-bundle:signing-key` and never leaves the Host; saving fails closed when secure
  storage is unavailable, and then export fails with that reason (no unsigned export).
- The Plugin bundles dialog (Settings → Plugins, the **Add** menu's **Plugin bundles…**) shows the
  signing key fingerprint, **Copy fingerprint** (so the user can tell a recipient what to expect)
  and **Create new key…** (confirmation; old bundles keep verifying with the key they embed but show
  a different fingerprint).

## Export

- The dialog lists the user plugins (the same candidates as remote plugin sync) with check boxes;
  **Export bundle…** exports the selected ones. Builtin plugins are not listed.
- The Host builds the archive (`exportPluginsArchive`), signs it, and returns the bytes; the renderer
  saves them through `IPlatformService.saveFile` (the native save dialog; suggested name
  `<plugin name>.orvletplugin`). Nothing is written without the dialog.

## Import

- **Choose bundle…** picks a file (`selectFile`); the Host reads that path (at most 60 MiB) and
  `inspectBundle({ filePath })` verifies it before anything is installed:
  - no signature entry, a malformed one, a digest mismatch or a bad signature: refused with the
    reason ("This bundle is not signed" / "This bundle was changed after it was signed"). There is
    no "install anyway";
  - a valid signature: the dialog shows the fingerprint, whether this fingerprint was seen before
    (a local list of fingerprints the user accepted, `<orvlet data root>/plugin-bundles/v1/known-keys.json`),
    the plugins and what each contains (skills, commands, agents, hooks, MCP servers), the bounded
    local content-review report, and explicit coverage limitations. The user must acknowledge that
    report before Install is enabled; a clean scan is not a malware or publisher-trust verdict.
- `inspectBundle` returns an `inspectionId`, the reviewed archive's digest and the content report;
  the Host snapshots caller-provided byte arrays (including Buffer views) before verification,
  retains that private copy rather than the caller's mutable storage, and keeps the exact reviewed
  bytes for 15 minutes (at most four reviews). Replacing the input bytes with a different valid
  publisher signature after review cannot change the accepted fingerprint or known-key record. **Install** calls
  `importBundle({ inspectionId, contentReviewDigest })`, which requires the acknowledged report
  digest and verifies those same bytes again, so a file replaced after the review is never installed;
  a path is not accepted there, and a review installs once. It then calls
  the existing `importPluginsArchive` with the verified archive (the same
  containment, size limits and no-overwrite rule as remote plugin sync) and records the fingerprint
  as known. Installed plugins start in the state the import path gives them; hooks and MCP servers
  keep their existing approval rules. Being signed means the file is unchanged since the holder of
  that key exported it, not that Orvlet reviewed it; the dialog says so.

## Uninstall

An imported bundle is an inline user plugin under `<orvlet data root>/plugins`, listed in the user
configuration's `plugins.dirs`. **Settings → Plugins → Remove** (and the `PluginManager` tool's
`remove`) deletes that plugin directory, its `plugins.dirs` entry, its enabled/options entry and its
plugin data, exactly like a marketplace plugin, so a panel or command it added stops being offered
and nothing it added survives.

## Verification

- `packages/services/test/pluginBundles.test.ts`: sign and verify round trip with a real exported
  plugin in a temporary home, inspection and install into a second temporary home by file path,
  refusal of changed bytes, appended bytes, truncated and foreign files and a swapped public key,
  fail-closed export without secure storage, and known-key recording.
- `packages/ui/test/pluginBundlesDialog.test.tsx`: export saves `<name>.orvletplugin` through the
  save dialog; import shows the fingerprint, whether it is known and the plugins' contents, and
  installs only on Install.
