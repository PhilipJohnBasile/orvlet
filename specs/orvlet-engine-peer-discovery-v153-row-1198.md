# Nearby Orvlet Engine discovery and provider setup

This row-specific behavior extends the Engine's opt-in LAN sharing (`specs/orvlet-engine-lan-sharing.md`)
with a user-triggered way to find an already shared Orvlet Engine and prepare a local provider for it.
It does not turn on sharing, start an Engine, or add distributed inference.

## Ownership and flow

- Main owns the Bonjour browse and resolve processes, their bounded lifetime, and their shutdown. The
  renderer requests one browse through `IPlatformService`; it does not spawn processes or open network
  sockets.
- The Model library → Engine page shows a **Nearby Orvlet Engines** card. Mounting the card, opening
  the page, or changing visibility does not browse. **Search** starts one bounded `_orvlet._tcp`
  browse in `local.`. A second click while one browse is active receives that browse's result.
- Main accepts only a resolved service whose TXT record has `api=openai`, `auth=key`, `path=/v1`, and
  `scheme=http` or `https`. The endpoint always uses the resolved host, resolved port, and fixed `/v1`
  path; TXT text is not used as a command argument or URL. Results are capped at 32, sanitized,
  deduplicated, and ordered by discovery. The key is never advertised.
- Discovery does not probe the endpoint or connect to it. A displayed name and endpoint are
  untrusted network announcements, not proof of identity. The card makes that clear.
- **Set up provider** is an explicit user action. It creates a personal `local-openai-compatible`
  provider whose base URL is the validated endpoint and opens that provider in the existing settings
  editor. It does not request models, test connectivity, save a credential, or start inference.
  Settings says the user must obtain the separate LAN key from the device owner and enter it in the
  normal provider editor. The user can cancel without creating a provider by not pressing the action.
- Provider settings and credentials remain owned by the existing local provider configuration and
  Host credential service. Discovery results are transient and are not persisted.

## Bounds and failures

- Use `/usr/bin/dns-sd` with an argument array and no shell. The Bonjour browse lasts at most 2 seconds; each
  resolve lasts at most 1 second, with at most 4 resolves concurrently and 32 instances total. The
  shared card also reads Tailscale peer status once with a 1.5-second limit; those records are shown
  as devices only, never assumed to be Orvlet Engines.
  Bound captured output and kill every child when finished, timed out, disposed, or Main quits.
- If `dns-sd` is missing or cannot execute, report a distinct unavailable state. An available browse
  with no valid services is an empty result. Malformed or unrelated announcements are omitted.
- No automatic retries, background scans, endpoint probes, key exchange, peer enrollment, or
  entitlement checks are part of discovery. mDNS traffic occurs only after **Search**.

## Verification

Focused Main behavior tests use a fake `dns-sd` child executable and injected time/limits to verify
argument arrays, valid TXT gating, bounded browse/resolve, deduplication, truncation, unresolved
counts, process termination and unavailable-versus-empty results. UI tests verify no browse on mount,
explicit Search, untrusted announcement labels, and that **Set up provider** creates only a base-URL
provider and navigates to the existing provider editor without a network request or credential.
Real-network visibility and a second-device model request remain separate acceptance gates.

## Real dns-sd acceptance (local-only interface)

`OrvletEngineClusterDiscovery.browse({ localOnly: true })` runs the same browse with every
`dns-sd` call prefixed by `-lo` (mDNSResponder's local-only interface). A second engine advertised
on this Mac with `dns-sd -lo -R` is visible there without any multicast on a network interface, so
the acceptance needs no Local Network permission. Parsing, the TXT gate (`api=openai`, `auth=key`,
`path=/v1`, `scheme=http|https`), the 32-instance and time bounds, the no-probe rule and child
termination are the unchanged production path; the Search card keeps the normal (all-interface)
browse. Concurrent local-only and normal browses each share their own in-flight result.

`tests/orvlet-engine-peer-discovery-real-dns-sd.row1198.test.ts` registers a valid and a
malformed-TXT `_orvlet._tcp` service with `/usr/bin/dns-sd -lo -R`, browses through the
production bounded runner (real child processes), and checks: the valid one is listed with its
resolved host and port, the malformed one is resolved and omitted, the only runner calls are
`dns-sd -lo -B/-L` (plus the absent `tailscale status --json`), no request reaches a peer, and
disposing a real browse before its deadline leaves no `dns-sd` child. Receipt:
`docs/parity-workstreams/receipts/1198-real-dns-sd-20261024/`. Cross-router multicast between two
Macs remains outside this local acceptance.
