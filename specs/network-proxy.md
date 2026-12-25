# Network proxy and custom root certificate

## Behavior

Settings → Privacy & network carries three fields, all blank by default:

- **HTTP proxy** (`httpProxy`): an `http://` or `https://` proxy URL
  (a bare `host:port` is read as `http://`). Blank means direct connection.
  System proxy environment variables (`HTTP_PROXY` and friends from the
  user's shell) are never silently inherited by the app's own traffic.
- **No proxy** (`httpProxyNoProxy`): comma-separated bypass rules —
  hostnames, domain suffixes (`.example.com`), wildcards (`*.corp.com`, `*`)
  and optional `:port` qualifiers. Matching hosts always connect directly.
- **Custom certificate** (`httpProxyCaCertPath`): path to a PEM root
  certificate that is **added** to the trust store. It never disables
  verification: a certificate that chains to neither the platform roots nor
  this root still fails.

Changes apply after an app restart; the settings UI says so and shows a
saved hint. Clearing all three fields restores direct connections.

## Coverage matrix (Orvlet's terms)

Proxied when configured:

| Traffic | Path |
| --- | --- |
| Model API requests from the Local Host | `createHostApiNetworkTransport` (undici `ProxyAgent`, per-URL no-proxy routing) |
| Model API requests from the agent runtime | CLI `network.*` config resolved from the same settings |
| MCP HTTP/SSE transports | `createMcpTransportFetch` in the MCP adapter |
| Web fetching by agent tools | Node web-fetch adapter (`proxyUrl`/`noProxy`/`caCertFile`) |
| Terminal and tool subprocesses | environment built by `agentProxyEnv` (`HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`) |
| Plugin marketplace and registry fetches | `registryFetch`/`fetch` wired to the Host transport in service composition |
| In-app page loads (embedded browser, app windows) | Electron session policy in `desktopNetworkPolicy` (`setProxy` + custom-root verify proc) |
| Engine file downloads | proxy/CA passed in the engine `hello` options (see `specs/orvlet-engine.md`) |

Never proxied, by design:

- Loopback engine traffic (per-process token, always direct).
- Remote-control transport and SSH remote-workspace connections (their own
  channels; a proxy setting must not reroute another device's session).
- There is no vendor account/backend traffic in the standalone workbench;
  nothing in this feature creates one.

## Failure semantics

- An invalid proxy URL fails the request closed with a visible error; it
  never silently falls back to a direct connection.
- An unreadable or malformed CA file fails the affected request closed for
  the same reason.
- The custom root is merged with the platform roots, never substituted for
  them (`mergeHostApiCaCertificates`, Electron verify proc chain walk).
- Restart boundary: transports resolve settings once at startup and are
  disposed on shutdown, so a restart is the only application point; the UI
  states this instead of pretending live application.

## Ownership

- Settings fields are app settings (`validationAppSettings`), edited in
  `PrivacyNetworkSection`, synced like other network preferences.
- The Local Host owns the Node transport (`nodeApiNetwork`); the desktop
  Main owns Electron session policy (`desktopNetworkPolicy`); the agent
  runtime receives the same values through its `network.*` config and
  subprocess environment. No layer keeps a second proxy configuration.

## Acceptance

`packages/services/test/nodeApiNetwork.proxy.test.ts` runs a local forward
proxy and a local HTTPS origin under a test root CA: proxied requests reach
the origin only through the proxy, bypass-listed hosts connect directly,
a wrong root still fails verification while the configured root succeeds
(direct and through CONNECT), and a blank proxy connects directly even when
`HTTP_PROXY` points at a dead proxy in the environment.

## System proxy, PAC, WPAD and SOCKS5 (provider and sign-in traffic)

Four more settings, **all off by default**, apply to the Local Host transport
(`createHostApiNetworkTransport`): provider requests and sign-in/OAuth requests made through it.
Like the fields above they resolve once at startup (restart boundary).

| Setting | Meaning |
| --- | --- |
| `httpProxyFollowSystem` (boolean) | Follow the macOS system proxy, read with `scutil --proxy` (asynchronous `execFile`, 3 s limit). Only on macOS; elsewhere it is a visible error, never a silent direct fallback. Reads HTTP/HTTPS/SOCKS proxies, the exception list and a system PAC URL. |
| `httpProxyPacUrl` (`http(s)://` URL) | The user's own PAC script. Fetched directly (no proxy, 5 s, 1 MiB limit) only because the user typed it, once per transport lifetime. |
| `httpProxyWpad` (boolean) | Opt-in WPAD discovery: DNS candidates `wpad.<parent domain>/wpad.dat` for the machine's domain suffixes (never the bare TLD), in order, first HTTP 200 wins. DHCP option 252 is not implemented. A system "auto-discover" flag is honoured only when this is on. |
| `httpProxySocks5` (`socks5://[user:pass@]host:port`) | An SOCKS5 proxy, spoken by an in-tree RFC 1928 client (CONNECT, domain-name addressing so the proxy resolves DNS; RFC 1929 username/password). No dependency. |

Precedence per request: bypass rules (`httpProxyNoProxy`, and the system exception list for system
results) → explicit `httpProxy` → `httpProxySocks5` → PAC URL → WPAD → system proxy → direct.
The first configured source decides; a later source is never consulted because an earlier one failed.

PAC rules: `FindProxyForURL(url, host)` runs in a fresh `vm` context that has no host objects
(only strings go in), code generation from strings disabled, a 1 s execution limit, and the
standard helpers (`isPlainHostName`, `dnsDomainIs`, `localHostOrDomainIs`, `isResolvable`,
`isInNet`, `dnsResolve`, `myIpAddress`, `dnsDomainLevels`, `shExpMatch`, `weekdayRange`,
`dateRange`, `timeRange`) written inside the sandbox. DNS is asynchronous, so `dnsResolve` and
`isResolvable` know only the request host, resolved before evaluation (2 s bound); other names
resolve to null. Only the first entry of the result is used (`DIRECT`, `PROXY`, `HTTPS`,
`SOCKS`/`SOCKS5`); there is no fall through to later entries, which would be a hidden retry.

Failure semantics: any failure (scutil, PAC fetch or evaluation, WPAD with no candidate answering,
SOCKS handshake, unreachable proxy) fails that request with an English error naming the proxy or
PAC URL as `scheme://host:port` — never user names, passwords, query strings — and never connects
directly or retries. Credentials are never logged.

Ownership: settings are app settings; `nodeApiNetwork` owns the transport; `hostProxyRouting`
owns resolution; `socks5Connector` the handshake. No other layer keeps a copy.

Acceptance: `packages/services/test/hostProxyRouting.test.ts` (loopback fixtures only) proves a
provider-style request reaches the origin through an HTTP CONNECT proxy, a SOCKS5 proxy (with and
without credentials, wrong credentials fail naming the proxy without the password), a PAC file
served on loopback (including the sandbox timeout and helpers), a mocked `scutil` system proxy and
WPAD candidates; and that with no setting the request is direct and `scutil`, PAC and WPAD are
never touched.

## Settings controls for the four routing settings (row 1909, 2026-10-31)

Settings → Privacy & network shows the four settings under the proxy fields, all off or blank by
default; they are saved like the proxy fields and apply after a restart (the same saved hint):

- **SOCKS5 proxy** (`httpProxySocks5`): a text field. A value the transport would reject (not
  `socks5://` / `socks5h://` or a bare `host:port`, no host) is refused in the field with a reason and
  is not saved (`proxyFieldValidation.ts`); blank removes the setting.
- **Proxy auto-config (PAC) address** (`httpProxyPacUrl`): a text field accepting only `http://` or
  `https://` addresses; blank removes it.
- **Follow the macOS system proxy** (`httpProxyFollowSystem`) and **Discover a proxy automatically
  (WPAD)** (`httpProxyWpad`): switches, off by default.

`normalizeSettingsPatch` trims the two text values and removes them when blank. The descriptions say
what each does, that they apply only when no explicit proxy is set, and that a failing proxy fails the
request.

Executed: `packages/ui/test/proxyFields.row1909.test.tsx` (3) and the real-app run
`tests/fixtures/proxy-socks5-pac-settings-real-app.row1909.mjs`, which sets SOCKS5 and then a PAC address
through these controls, restarts, and shows the Local Host's explicit MCP Registry search reaching a real
local SOCKS5 server (directly from the setting and via a PAC served on loopback) without leaving the
machine. Not run: the macOS system proxy path against a real System Settings proxy (changing it is a
system setting, not done here), real WPAD discovery, DHCP option 252 and CIDR system exceptions (not
implemented). Agent-runtime and Electron session/webview traffic still do not follow these four
settings.

## Custom CA X.509 verification in Electron sessions (row 3309)

When `httpProxyCaCertPath` is configured and insecure certificates are not enabled for a session,
Main installs a certificate verification callback (`desktopNetworkPolicy.ts`) backed by a pure-TypeScript
DER/X.509 verifier under `packages/desktop/src/main/network/` (`x509Asn1.ts`, `x509DerReader.ts`,
`x509NameConstraints.ts`, and `x509CustomCaVerifier.ts`) using Node's `node:crypto`
(`X509Certificate`), `node:tls` (`checkServerIdentity`), and `node:net` (`isIP`).

- **Authority-only intervention.** The callback intervenes only when Chromium fails verification
  with `ERR_CERT_AUTHORITY_INVALID` (`errorCode === -202`, or `verificationResult` equal to
  `net::ERR_CERT_AUTHORITY_INVALID` / `ERR_CERT_AUTHORITY_INVALID` when `errorCode` is omitted).
  Any other failure (wrong hostname, expired, revoked, invalid) returns Chromium's default decision
  (`-3`) without override.
- **Chain parsing and bounds.** Trusted PEM certificates are parsed from `httpProxyCaCertPath`, and
  the server-presented chain is walked from `request.certificate` through `issuerCert` links with
  cycle protection and a strict maximum chain depth of 10 certificates. Missing raw PEM/DER data
  fails closed.
- **Direct self-signed leaf trust.** A single-certificate chain is accepted directly only when its
  exact DER bytes match an explicitly configured PEM certificate, it is self-issued with a valid
  self-signature, and it satisfies every leaf check below. A pinned non-self-issued leaf without a
  trusted CA chain is rejected.
- **Full chained verification.** Otherwise the verifier constructs a path from the leaf through
  zero or more presented intermediates to a trusted CA anchor (`BasicConstraints` `cA: true`),
  enforcing on every link:
  - Cryptographic signature verification via `child.verify(issuer.publicKey)`, matching issuer/subject
    distinguished names, and `AuthorityKeyIdentifier`/`SubjectKeyIdentifier` (and issuer/serial)
    consistency when present.
  - Validity window (`validFrom <= now <= validTo`).
  - Strong cryptographic algorithms and keys: rejects MD2, MD5, SHA-1 signatures (including
    `RSASSA-PSS` with SHA-1 or weak hash/MGF1 digests) and RSA/RSA-PSS keys smaller than 2048 bits.
  - CA constraints on the root and every intermediate: `BasicConstraints` `cA === true`,
    `pathLenConstraint` respected (`nonSelfIssuedIntermediatesBelow <= pathLenConstraint`), and
    `KeyUsage` including `keyCertSign` (bit 5) whenever `KeyUsage` is present.
  - Leaf constraints: `checkServerIdentity(hostname, cert)` (DNS SANs, IP SANs, wildcard rules, and
    CN fallback when unconstrained), strict DER `BIT STRING` `KeyUsage` validation across the chain
    allowing `digitalSignature`, `keyEncipherment`, or `keyAgreement` on the leaf when present (and
    forbidding `keyCertSign` without `cA: true`), and `ExtendedKeyUsage` including
    `id-kp-serverAuth` (`1.3.6.1.5.5.7.3.1`) or `anyExtendedKeyUsage` (`2.5.29.37.0`) whenever EKU
    is present on any certificate in the path.
  - `NameConstraints` (`2.5.29.30`) on any CA in the path: enforces `permittedSubtrees` and
    `excludedSubtrees` for `dNSName` (tag 2, strict RFC 6125 label-boundary matching so
    `notexample.com` never matches `example.com`) and `iPAddress` (tag 7, strict contiguous CIDR
    subnet masks for IPv4 and IPv6) against all subordinate certificates and the requested hostname,
    requiring explicit matching SAN entries on the leaf (no CN fallback or wildcard bypass under
    constrained CAs) and failing closed on unsupported name types, non-contiguous IP masks, or
    non-default distance bounds.
  - Critical-extension allowlist on every certificate in the path: rejects any unknown or malformed
    critical extension outside the supported OIDs (`2.5.29.14`, `2.5.29.15`, `2.5.29.17`,
    `2.5.29.19`, `2.5.29.30`, `2.5.29.31`, `2.5.29.32`, `2.5.29.35`, `2.5.29.37`,
    `1.3.6.1.5.5.7.1.1`).
  - **Structured non-PII diagnostics.** `verifyDetailed` returns `{ valid: true }` or
    `{ valid: false, reason }` using a closed set of machine-readable non-PII rejection codes
    (`invalid_hostname_input`, `invalid_chain`, `chain_depth_exceeded`, `hostname_mismatch`,
    `untrusted_chain`, `certificate_expired`, `certificate_not_yet_valid`,
    `weak_signature_algorithm`, `weak_public_key`, `unknown_critical_extension`,
    `ca_basic_constraints_missing`, `path_length_exceeded`, `key_usage_violation`,
    `extended_key_usage_violation`, `name_constraints_violation`). Local warnings log only the
    reason code and never include hostnames, IP addresses, subjects, or PEM material.
- **Ownership and failure semantics.** Desktop Main owns the session verify proc and keeps Orvlet's
  offline request filter, restricted-profile embed filter, and per-task browser partition wiring
  intact. Any unreadable/malformed CA file, parse error, or policy violation fails closed by
  returning Chromium's default verification result (`-3`).
- **Verification.** `packages/desktop/test/customCaX509Verification.row3309.test.ts` exercises real
  ephemeral X.509 chains (valid chains, wrong hostname, expired leaf/CA, `CA:FALSE` intermediate,
  `pathLen:0` violations, missing `serverAuth` EKU, excluded/permitted `NameConstraints`, unknown
  critical extensions, untrusted chains with an appended trusted CA, self-signed trusted leaf
  constraints, weak keys/digests, and non-`-202` error codes) without launching Electron or GPU
  workloads.
