# Credential broker of the command sandbox proxy

## Goal

A sandboxed command sometimes needs to call an authenticated service (a registry, an issue
tracker, an internal API). Handing it the token puts the token in the command's environment, its
output, the transcript and the model's context. Like Codex's credential-injecting network proxy,
the command sandbox's allowlist proxy can add the secret itself: the command calls a broker URL on
the loopback proxy and never sees the secret.

## Configuration

- A command sandbox policy (project, default or permission profile) may list up to 16
  `credentialBrokers` (`packages/shared/src/credential-broker.ts`):

  ```json
  { "name": "tracker", "url": "https://api.tracker.example/v2", "header": "Authorization", "format": "Bearer {secret}" }
  ```

  `name`: lower-case letters, digits, `-` and `_` (up to 40); `url`: the service's http(s) base URL
  without credentials, query or fragment; `header` (default `Authorization`); `format` (default
  `Bearer {secret}`, must contain `{secret}`).
- The secret is stored in Orvlet's credential store as `broker:<name>` on the machine that runs the
  agent (sealed with the Keychain-held Safe Storage key on macOS). **Settings → Command sandbox →
  Network: Allowlist → Credential brokers** adds a broker with its secret and removes it (removing
  also deletes the secret). The renderer can store and delete a `broker:` secret but never read it
  (`createRendererCredentialService`); the same change closes the `storage:` namespace to the
  renderer as `specs/encrypted-storage.md` requires.
- Brokers work only with network **Allowlist** (the proxy they run on). While Orvlet works offline
  (`specs/offline-mode.md`) sandboxed commands have no network, so brokers are unavailable.

## Use

- A command in allowlist mode gets `ORVLET_BROKER_<NAME>_URL`
  (`http://orvlet:<command credential>@127.0.0.1:<port>/__orvlet_broker/<name>`), for example
  `curl "$ORVLET_BROKER_TRACKER_URL/issues?state=open"`.
- The proxy (`adapters/src/sandbox/credential-broker-route.ts`) accepts the request only with the
  command's own credential (the same per-command credential as the proxy variables, as
  `Proxy-Authorization` or `Authorization: Basic`), only for that command's brokers, and only for
  paths below the broker's base path: a `.` or `..` segment, also percent-encoded (`%2e%2e`), and an encoded `/` or `\` in a segment are refused, and the joined URL must still be below the base path after the URL parser normalized it. It removes the request's `Authorization`,
  `Proxy-Authorization`, `Host`, hop-by-hop headers and the broker's header, sets the header to the
  formatted secret, and forwards the request (with its `Content-Length` body; chunked bodies are
  refused with 411) to the service over http or https. The response streams back.
- Broker requests do not go through the allowlist decision: the broker is the user's explicit
  choice. Every other host follows the allowlist as before.
- The secret comes from the agent's own Host (`interaction/requestBrokerCredential` over the
  private pipe, answered from `broker:<name>`). The plain CLI has no Host: it reads
  `ORVLET_BROKER_SECRET_<NAME>` from the agent's own environment; every `ORVLET_BROKER_SECRET_*`
  variable is removed from every command's environment, whatever the shell environment policy
  allows.
- Errors name the broker or the service, never the header value: "no broker named …", "no secret is
  stored for …", "could not reach …". Nothing is retried.

## Verification

`apps/orvlet-cli/packages/adapters/test/sandbox/credential-broker.test.ts` (real `sandbox-exec`, a
local HTTP service): the command's POST through its broker URL reaches the service with
`Authorization: Bearer <secret>` in place of the command's own header, with its body; the
command's environment, arguments and output do not contain the secret; a path leaving the base, an
unknown broker and a missing secret are refused without reaching the service; percent-encoded dot
segments, encoded slashes and backslashes are refused (unit cases), and a command's
`--path-as-is` request with `%2e%2e` never reaches the service.
`apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation.test.ts` (last case): a real app's Bash
command in allowlist mode uses `ORVLET_BROKER_TRACKER_URL`; the service gets the secret and the tool
result sent to the model does not contain it.
`packages/services/test/credentialBroker.test.ts`: the renderer credential service stores a broker
secret but cannot read it back, and cannot touch `storage:` keys.
