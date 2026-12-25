# Local model signatures and publisher trust

Open **Settings → model Library → Signature** on a local model to verify its installed artifacts.
The dialog shows unsigned, unknown, trusted, revoked or invalid status, the self-declared publisher
label, full public-key fingerprint, covered file count and verification detail.

Compare the full fingerprint through your own independent channel before choosing **Trust this
fingerprint**. A publisher label alone does not verify identity. **Publisher trust** lists recorded
keys and permits revocation even after their original model is removed or corrupt. Trust can be
granted only through fresh verification of a specific model.

Unsigned models remain usable by default. A signed model must have a valid complete manifest and
a trusted key before loading. Unknown, revoked, tampered, missing-file or malformed signatures
refuse before inference with HTTP 403 `permission_error`. Removing a previously trusted location's
signature cannot silently downgrade it to unsigned after restart. Trust and revocation persist
locally; a trust change unloads resident chat, embedding and image state under the native owner.

## Author an independent signature

The repository provides a Node Ed25519 utility. Select your own private-key path outside the
model directory. Commands use exclusive writes and refuse to overwrite existing files:

```sh
node packages/desktop/scripts/model-artifact-signature.mjs keygen /chosen/private-key.pem
node packages/desktop/scripts/model-artifact-signature.mjs sign \
  /chosen/model /chosen/private-key.pem 'Publisher label'
```

The keygen output includes the public fingerprint; the private key remains at your chosen local
path and is never installed in the desktop. Signing an MLX directory writes
`.orvlet-signature.json`. A GGUF file uses `<primary-filename>.orvlet-signature.json`; split GGUF
manifests include the named shard set. Extensionless GGUF files use the same convention.

The open versioned manifest hashes the full covered artifact set. Verification streams file
hashes, rejects symlinks and incomplete coverage, and checks file identities around hashing and
loading. An explicit download can retain an unknown publisher's valid signed files for review;
installation does not grant trust. No automatic key discovery or trust occurs.

## Qualification

Thirty native tests, four contract/authoring/rendered UI tests and an actual native model workflow
passed. Temporary copies of Qwen3-0.6B MLX and Llama-3.2-1B GGUF refused unknown trust, loaded and
generated after explicit trust, unloaded on revocation, retained revocation after restart, and
refused tampering and signature removal. Original cached models were preserved.

This qualifies the reachable native Library workflow. Packaged Electron interaction and real
signed image/draft generation were not exercised. Signatures prove artifact integrity and
possession of a trusted key, not inference accuracy or separately selected LoRA adapters,
chat-template overrides or prompt content. See the [full format and admission contract](../specs/model-artifact-signatures.md).
