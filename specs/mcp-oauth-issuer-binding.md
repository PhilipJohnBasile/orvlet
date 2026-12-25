# MCP OAuth issuer binding and Client ID Metadata Documents (row 1972)

Owner: `apps/orvlet-cli/packages/adapters/src/mcp/oauth*.ts`. Extends `specs/mcp-oauth-storage.md`.
The user-selected MCP server's authorization is never a product-account dependency; nothing here
contacts a service other than the MCP server and the authorization server it names.

## Product rules

- **RFC 9207 `iss` on the callback.** When the authorization server's metadata sets
  `authorization_response_iss_parameter_supported: true`, a callback without `iss` is rejected. A
  callback whose `iss` is not exactly the metadata `issuer` (simple string equality) is rejected,
  whether or not the server advertises support. A callback with more than one `iss` is rejected.
  A rejected callback never reaches the token endpoint: no code is exchanged and no credential is
  stored. The failure is `IssuerMismatchError` (`kind: "authorization_response"`) or, for a repeated
  parameter, an `Error` that names the problem; it is reported as a failed sign-in.
- **Credentials are bound to their issuer.** The issuer recorded with a stored sign-in (the
  metadata `issuer`, stamped by `saveTokens`) is the only authorization server that may receive its
  refresh token. Before a refresh, discovery must yield the same issuer; a different issuer means
  the refresh token is **not sent**, the stored tokens are invalidated (the client record is kept),
  and the user must sign in again (`interactive authorization required`, reason `issuer_changed`).
  A cached discovery record for another issuer is never used for a refresh. The access token is
  not handed to a request while a fresh cached discovery record names a different issuer. A sign-in
  stored before issuers were recorded has no issuer; it is stamped with the issuer discovered at its
  next refresh (nothing is invented earlier).
- **Client ID Metadata Documents.** A server entry's `oauth.clientMetadataUrl` (HTTPS, non-root
  path) names a document the user hosts. When the authorization server advertises
  `client_id_metadata_document_supported: true`, that URL is the `client_id` and no dynamic client
  registration request is made. Otherwise registration proceeds as before. A static `clientId`
  always wins. Orvlet has no default URL: with none configured the behaviour is unchanged, and no
  client id or document is ever fabricated. A non-HTTPS URL is a configuration error.
  Changing the URL needs a new sign-in (it is part of the credential key prefix, only when set).

- **Settings and sign-out carry the URL (2026-11-10).** `oauth.clientMetadataUrl` is part of the shared
  authorization-code OAuth config, the protocol server schema Settings saves, plugin-resolved configs and the
  `mcp/signOut` request, because it is part of the credential key prefix: a sign-out that omitted it would not
  find a CIMD-keyed sign-in.
- **Refresh scope forwarding (`sendScopeOnRefresh`, SDK `2.4.0`).** Authorization-code configs support
  optional `sendScopeOnRefresh?: boolean`. When `true`, `oauth-refresh.ts` forwards the active scope
  (`tokens.scope ?? config.scope`) in `refreshAuthorization(..., { scope })` for strict OIDC / Entra ID
  authorization servers that require an explicit `scope` on `grant_type=refresh_token`. Default `false`
  omits `scope` (RFC 6749 §6).
- **Client credentials issuer binding & `private_key_jwt` (SEP-1046 / CVE-2026-104850).**
  `oauth.type === "client_credentials"` supports optional `expectedIssuer` (passed to SDK `2.4.0`
  `ClientCredentialsProvider` or `PrivateKeyJwtProvider` so client credentials are never sent to a
  different issuer than configured) and asymmetric client authentication via `privateKey` (PEM string
  or JWK object) + `algorithm` (for example `RS256` or `ES256`, plus optional `jwtLifetimeSeconds`).
  Either `clientSecret` or (`privateKey` + `algorithm`) must be supplied; `privateKey` is treated as a
  sensitive secret and is never logged or persisted in plain diagnostic output.

## State ownership

The interactive provider (`oauth-interactive.ts`) owns the transaction (state, verifier, issuer,
client). The credential record owns the issuer stamp. `oauth-refresh.ts` owns refresh and applies
the binding. The SDK's `auth()` performs the `iss` comparison from validated metadata.

## Acceptance scenario (loopback fixtures only; `adapters/test/mcp-oauth-issuer-row1972.test.ts`)

1. AS advertises `iss` support; callback carries the right `iss` -> tokens stored with that issuer.
2. Same AS; callback omits `iss` -> rejected, token endpoint never called, nothing stored.
3. Callback carries another issuer -> rejected, token endpoint never called.
4. AS without the flag: no `iss` is accepted; a wrong `iss` is still rejected.
5. A stored sign-in for issuer A; discovery now returns issuer B -> refresh sends nothing to B,
   tokens are invalidated, sign-in required.
6. AS advertising CIMD with `clientMetadataUrl` set -> `client_id` is the URL and `/register` is
   never called; AS without CIMD -> `/register` is used.

## Not proven

No real authorization server or hosted metadata document was exercised; the fixtures are loopback.
