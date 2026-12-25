# Provider mutual TLS (client certificate)

Ledger row 2578. An Anthropic-compatible endpoint behind a corporate gateway may require mutual TLS.
Two optional provider settings supply the client certificate and key.

## Settings

- `api.clientCertFile`: path of a PEM client certificate (chain allowed).
- `api.clientKeyFile`: path of the matching PEM private key.
- Both or neither. One without the other is refused with
  "Client certificate and client key must be set together." Empty or null clears both.
- Edited in Settings > Models > provider > Advanced ("Client certificate file" and "Client key file").
  Only the paths are stored; the key material is never copied into Orvlet's settings.
- Applies only to providers whose API format is `anthropic-messages`, and only to requests whose origin
  equals the provider's base URL origin. Other providers and other origins never receive the certificate.

## Runtime

- The files are read when a request connects, not when settings load. A changed file is picked up by the next
  request; an Agent is reused while the file contents are unchanged (compared by a SHA-256 digest that is not logged).
- The credentials are the `cert` and `key` options of an undici `Agent` `connect` block for that request.
  Server certificate verification is unchanged: system roots plus the configured custom CA (`ORVLET_AGENT_CA_CERT` or the network setting), which is added to this Agent's trust list.
- Redirects stay governed by the existing same-origin refusal.

## Errors and logging

- An unreadable or empty file fails the request with a message that names the setting only:
  "The client certificate file setting could not be read." or "The client key file setting could not be read."
  The message and its cause never contain the path or any key material.
- No logger call, error, status line or diagnostic includes either path or file content.
- No network traffic other than the model request itself is added.

## Checks

`apps/orvlet-cli/packages/adapters/test/provider-mtls.row2578.test.ts` starts a local HTTPS server with
`requestCert` and `rejectUnauthorized`, using a CA and client certificate generated in the test with `openssl`.
It proves the request succeeds with the client certificate, fails without it, refuses a half-set pair, reports an
unreadable file without the path, does not send the certificate to another origin, and never logs the paths.
`tests/fixtures/provider-mtls-settings-real-app.row2578.mjs` exercises the settings fields in the real app
(not run in the authoring session).
