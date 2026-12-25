# Orvlet Engine peer discovery (v153 row 583)

This adds a user-requested way to inspect Orvlet Engine peers that advertise
`_orvlet._tcp` on the local network, plus a read-only list of online Tailscale
devices when the local `tailscale` CLI is available. The API browse is a
discovery surface: each remote Orvlet Engine found that way serves only its own
loaded model. GGUF cluster workers advertise separately as
`_orvlet-cluster._tcp` and can fill a sharded load's peer list ("Cluster
workers" below); coordinator election, cross-Mac scheduling beyond that load
and inference recovery remain unsupported.

## Ownership and event order

```text
user presses Find peers
  → Renderer invokes Main through the typed platform contract
  → Main performs one bounded DNS-SD browse/resolve and one bounded
    `tailscale status --json` read (when available)
  → Main validates and returns names, addresses, and advertised endpoints
  → Renderer displays that result until the next browse or tab teardown
```

The result is ephemeral. Main owns the child processes and stops them on
timeout, disposal, or app shutdown. The renderer owns only the current display
of a validated result. Mounting the card or opening Settings does not browse.

## Accepted behavior

- The action is explicit and starts one browse of `_orvlet._tcp` in `local.`.
  Browse and resolve have short deadlines, bounded output, and a cap of 32
  records. Duplicate or removed DNS-SD instances do not appear twice.
- A Bonjour record is listed only if its TXT values identify the existing
  authenticated OpenAI-compatible Engine contract: `api=openai`, `auth=key`,
  `path=/v1`, and `scheme=http` or `https`. The endpoint is built from the
  resolved hostname, port, scheme, and fixed `/v1` path; TXT data never becomes
  a URL or command argument. The service key is never present in Bonjour.
- If `tailscale status --json` can be read, only online peer devices with an
  IPv4 address in `100.64.0.0/10` are shown. They are explicitly labelled as
  Tailscale devices, not as confirmed Orvlet Engines. Tailscale peer status is
  read once; no peer is probed, contacted, enrolled, or assigned a model.
- The Find peers action never sends an HTTP request to a peer, reads or requests
  a LAN key, changes provider settings, writes files, starts an Engine, or saves
  peers.
  Names and DNS-SD/Tailscale output are untrusted text and are not logged.
- A missing `dns-sd` or Tailscale CLI is reported as an unavailable source,
  separately from an empty result. The other source can still return results.
- No browse starts while the card is hidden or merely mounted. Offline-mode
  policy continues to govern whether the Main browse command is admitted.
- A Bonjour result may be used to explicitly prepare a standard personal
  OpenAI-compatible provider with that validated base URL. This action stores
  only the endpoint, opens the existing provider settings editor, and never
  probes the peer or supplies its separate LAN key. The user must obtain that
  key from the Engine operator and enter it in provider settings. Tailscale
  device results do not offer provider setup because they are not confirmed
  Orvlet Engines.

## Validation cases

- Parse only live `_orvlet._tcp` browse entries and retain the latest add/remove
  state in first-seen order.
- Resolve only records with the four required TXT fields, safe host and valid
  port. Reject malformed, overlong, duplicate, unrelated, and command-like TXT
  values; confirm the generated path is always `/v1`.
- Parse only online Tailscale peers in `100.64.0.0/10`; exclude self, offline,
  invalid, and public addresses. Ignore unrelated JSON fields.
- Through injected child-process outputs, verify the production service invokes
  only `dns-sd -B`, `dns-sd -L`, and `tailscale status --json`, all with argument
  arrays and finite limits. Verify no endpoint probe or peer connection occurs.
- UI acceptance checks an explicit button, visible source states, endpoint
  display and no browse before the action. Real Bonjour and Tailscale visibility
  remain environment-dependent acceptance gates.

## Cluster workers (`_orvlet-cluster._tcp`)

The GGUF cluster (specs/orvlet-engine-distributed-inference-v153-row1197.md,
"Row 502 implementation") is the worker/runtime protocol. Discovery feeds it as
follows; it still never authorizes a peer.

- `orvlet-engine cluster-worker … --advertise <name>` registers
  `_orvlet-cluster._tcp` in `local.` for its paired TLS PSK listener, only after
  that listener is ready, and withdraws it when the worker stops. The record is
  scoped to the one interface that owns the listen address
  (`DNSServiceRegister` with that interface index); a `127.0.0.1` test worker
  registers on mDNSResponder's local-only interface
  (`kDNSServiceInterfaceIndexLocalOnly`), so nothing is announced on a network.
  The instance name is 1–63 printable bytes. Without `--advertise` nothing is
  announced.
- The TXT record holds public facts only, in this order: `proto=llama-rpc`,
  `auth=tls-psk`, `v=1`, `identity=<pairing identity>`, `addr=<listen IPv4>`.
  The pairing key is never advertised.
- Main's `OrvletEngineClusterDiscovery.browseClusterWorkers({ localOnly })` runs
  one bounded `dns-sd -B _orvlet-cluster._tcp local.` and `dns-sd -L` per
  instance (with `-lo` first when `localOnly`), with the same deadlines, output
  bound and 32-record cap as the API browse. A worker is listed only when the
  record has exactly those `proto`, `auth` and `v` values, a valid identity, a
  port from 1024 to 65535 and an `addr` that is RFC 1918, IPv4 link-local or
  Tailscale; `127.0.0.1` is accepted only by the local-only browse. It never
  connects to a worker.
- `buildOrvletClusterLoadFromWorkers(workers, pskKey)` turns 1–7 selected
  workers into the Engine `load`'s `cluster` parameter: a node id per worker,
  each worker's advertised address and port, their shared pairing identity, and
  the pairing key the user supplied. Workers with different identities or the
  same endpoint are refused. The Engine validates the peers again and the TLS
  PSK handshake, not the record, proves each worker.
- Tailscale devices (above) are not cluster workers: they have no advertised
  port or identity. A Tailscale address is a valid cluster node address when the
  user enters it with the worker's port.

Verification: `tests/orvlet-engine-cluster-discovery-v153-row-583.test.ts`
(record validation, local-only arguments, load mapping),
`DistributedClusterAdvertisementRow583Tests` (TXT wire format, local-only
interface for loopback, name validation), and the real two-Engine run
`packages/services/test/ggufClusterRealModel.test.ts`, where the leader's peer
comes from the local-only browse of the advertising worker. A physical second
Mac on a LAN (network advertisement, Local Network permission on both Macs) is
an owner-run acceptance; the same test runs against it with
`ORVLET_CLUSTER_REMOTE=1`.
