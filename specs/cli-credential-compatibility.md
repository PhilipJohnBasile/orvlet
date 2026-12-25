# CLI credential compatibility boundary

The CLI shared credential store and the desktop Host can encounter the same credential file. The file lock and atomic replacement remain owned by the existing shared store; this compatibility change does not introduce another credential file or a second writer.

The default CLI cipher is a legacy reader only. It may decode known `enc:v1:` records and unprefixed historical plaintext without changing them. The environment secret and the historical machine-derived keys exist only to recover those old records: the configured secret is tried first, then the machine key with the current prefix, then the same key with the frozen pre-rename prefix (`zcode-credential-fallback:`, compatibility data in its own module); the authentication tag identifies the matching key. On the desktop a successful `enc:v1:` read is re-encrypted with OS storage under the file lock; the CLI reader leaves the record unchanged because it cannot write. Neither authorizes new encrypted writes. New writes require an explicitly supplied OS-backed credential-store implementation and otherwise fail before the shared store acquires its write lock or changes the file.

The default reader rejects every unsupported `enc:` format, including the desktop `enc:os:v1:` envelope. Ciphertext is never returned as a token. Error messages contain no ciphertext or plaintext. Failed reads, guarded deletes, or writes preserve the original file bytes and unrelated records. The synchronous compatibility loader reports unsupported ciphertext as unavailable.

The MCP adapter accepts a complete asynchronous `SharedOrvletCredentialStore` through `mcpOAuth.credentialStore`. Its default store is now OS-backed (`specs/mcp-oauth-storage.md`): under a Host it is the Host-owned store reached through the private, runtime-validated and bounded `interaction/mcpOAuthCredentials` request (only `mcp:oauth:` keys; bulk and compare-and-delete operations applied under the Host's file lock); a standalone CLI uses a Keychain-keyed cipher. The shared store awaits its cipher, so an asynchronous OS cipher plugs in directly. Provider credential references remain inaccessible to generic renderer or MCP credential operations.

Synthetic acceptance covers legacy decoding, rejection of desktop and unknown ciphertext, rejection of new writes with and without the old environment secret, and exact file preservation for failed single, bulk, replacement and guarded operations. This boundary does not qualify MCP OAuth authorization, refresh, native secure storage, or remote-host credential provisioning.

MCP OAuth verification (`apps/orvlet-cli/packages/cli/test/mcp-oauth-e2e.test.ts`,
`tests/mcp-oauth-host-store.test.ts`): the adapter completes discovery, dynamic client
registration, PKCE authorization, code exchange, pre-expiry refresh, refresh-and-retry after a 401
and a new sign-in after revocation, with the Host store and with the shipped `orvlet mcp login`
(Keychain stand-in folder under `ORVLET_ENV=test`), and keeps no token in plaintext on disk. Without
an OS store the first write of the discovery record fails and the sign-in stops before a client is
registered.
