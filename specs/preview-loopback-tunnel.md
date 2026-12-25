# Local-first loopback preview tunnel and remote environment port forwarding

Clean-room behavior specification for Orvlet Wave 1F (`WS-1F`). Cross-references
[specs/peer-environments.md](peer-environments.md), [specs/managed-policy.md](managed-policy.md),
and [specs/remote-control.md](remote-control.md).

## Goal

Let one Orvlet desktop app render `localhost` dev servers running on a saved peer Orvlet environment
natively inside local Electron preview tabs (preserving real origins, HMR WebSockets, and 60fps
scrolling) and explicitly forward arbitrary remote peer loopback ports onto local loopback
(`127.0.0.1:<localPort>`).

Everything runs strictly local-first over Orvlet's existing pinned-certificate HTTPS peer transport.
There is **zero** hosted vendor relay, cloud tunnel, account prerequisite, or telemetry.

## Ownership and boundaries

```text
Remote peer preview tab / local client
  ── TCP (127.0.0.1:<localPort> or SOCKS5 127.0.0.1:<socksPort>) ──► Main (LoopbackTunnelManager)
        │  pinned-cert TLS + Bearer token + GET /api/preview/tunnel?port=<N>
        ▼
Peer host Main (RemoteControlController + PreviewTunnelServer)
  ── pre-upgrade dial 127.0.0.1:<N> (fallback ::1:<N>) ──► Peer host loopback dev server
```

| State / Decision | Single owner | Notes |
| --- | --- | --- |
| `enablePreviewTunnel` user setting | `setting.json` via `ISettingService` | Off (`false`) by default; explicit opt-in on the host serving loopback ports. |
| Administrator policy (`enablePreviewTunnel`) | `managed-requirements.json` / `managed-settings.json` / macOS device profile | Fail closed on unreadable, conflicting, or invalid policy. |
| Tunnel admission, active sockets, live kill-switch | Host `RemoteControlController` + `PreviewTunnelServer` (`packages/services/src/remote-control/previewTunnelServer.ts`) | Owns every active tunnel connection on the host; no task state. |
| Local loopback TCP forwards & SOCKS5 preview routers | Client Main `LoopbackTunnelManager` (`packages/desktop/src/main/peerEnvironments/loopbackTunnelManager.ts`) | Owns local `127.0.0.1` listeners and broadcasts changes to renderers via `IPlatformService`. |
| UI presentation (Settings & Preview menu) | Renderer (`RemoteControlSection`, `PeerPortForwardingSection`, `BrowserLocalServersMenu`) | Stateless views; mutations go exclusively through `useSettings()` and `IPlatformService`. |

## Wire protocol (`/api/preview/tunnel?port=<N>`)

1. **Transport**: Runs exclusively on the peer host's existing Remote Control HTTPS server
   (`startRemoteControlListener`). Clients establish TLS and verify the peer certificate's SHA-256
   fingerprint **before** writing the HTTP upgrade request or `Authorization: Bearer <token>`.
2. **Request**:
   - Method & path: `GET /api/preview/tunnel?port=<N>`
   - Standard RFC 6455 upgrade headers: `Upgrade: websocket`, `Connection: Upgrade`,
     `Sec-WebSocket-Version: 13`, `Sec-WebSocket-Key: <base64-16-bytes>`.
   - Standard Remote Control headers: exact `Host` (or allowed host), `Authorization: Bearer <token>`,
     and same-origin / absent `Origin` & `Sec-Fetch-Site`.
3. **Payload framing**: Binary WebSocket frames (`opcode 0x02`) carry raw TCP bytes bidirectionally,
   one WebSocket per tunneled TCP stream. Standard `ping`/`pong`/`close` control frames are honored.
   Raw bytes preserve HTTP/1.1, WebSocket upgrades (Vite/Next/Webpack HMR), cookies, and TLS end to end.
4. **Structured pre-upgrade error responses** (never completes `101 Switching Protocols`):
   - `400 Bad Request`: missing/invalid `Upgrade: websocket` or `Sec-WebSocket-Key`, or invalid `port`
     (non-integer, `< 1`, or `> 65535`).
   - `401 Unauthorized`: missing, malformed, unknown, or revoked device token.
   - `403 Forbidden`:
     - Missing `terminal:operate` scope (or forbidden `Origin` / `Sec-Fetch-Site`).
     - With header `x-orvlet-tunnel-disabled: 1`: `enablePreviewTunnel` is off, blocked by managed
       policy, or settings/policy files are unreadable.
     - With header `x-orvlet-tunnel-port-refused: 1`: `port` equals the listener's own `servedPort`
       (loopback SSRF guard), OR pre-upgrade dial to `127.0.0.1:<N>` and `::1:<N>` failed because
       nothing listens there.
   - `421 Misdirected Request`: `Host` header does not match the listener's expected or allowed hosts.
   - `429 Too Many Requests`: per-source request rate limit or authentication lockout.

## Security invariants

1. **High-privilege scope gate (`terminal:operate`)**:
   - Opening a raw TCP connection to a host's loopback interface is equivalent in trust to local
     command execution. Every tunnel upgrade MUST hold `terminal:operate` in the paired device's
     stored grant (`specs/peer-environments.md`, "Scoped grants").
   - Linked environments (`read`, `limited`, `full`) never receive `terminal:operate` and are always
     refused with `403`.
   - Revoking a device immediately terminates every active tunnel socket belonging to that device.
2. **Explicit opt-in + fail-closed managed-policy kill-switch + live termination**:
   - `enablePreviewTunnel` defaults to `false` in `AppSettings`.
   - Managed policy can forbid tunneling in either `managed-requirements.json` (`"enablePreviewTunnel": false`,
     or `"allowRemoteAccess": false`) or `managed-settings.json` (`"enablePreviewTunnel": false` /
     `{ "value": false, "locked": true }`).
   - Any unreadable, malformed, or conflicting settings/policy source **fails closed** (`allowed: false`).
   - `FAIL_CLOSED_MANAGED_REQUIREMENTS` sets `enablePreviewTunnel: false`.
   - The server subscribes to live policy/settings change notifications **before** evaluating policy
     and dialing loopback so a turn-off during dialing is never missed.
   - When `enablePreviewTunnel` flips to `false` (via user settings or managed policy file change),
     the live watcher immediately closes all active tunnel WebSockets and their upstream TCP sockets.
3. **Self-port loopback SSRF guard (`servedPort`)**:
   - The server refuses any tunnel whose target `port` equals `servedPort` (the TCP port the Remote
     Control listener itself is bound to) and any port outside `1..65535`, preventing a client or
     malicious page from tunneling back into Orvlet's own listener port.
4. **Pre-upgrade loopback dial**:
   - Before writing `101 Switching Protocols`, the server dials `127.0.0.1:<N>` and falls back to
     `::1:<N>` (bounded timeout: 5 seconds).
   - If nothing accepts the connection, the server rejects the handshake with `403` and
     `x-orvlet-tunnel-port-refused: 1`, letting clients distinguish an unused remote port from an
     unreachable peer environment.
5. **Bounded write-buffer backpressure (`1 MiB` high-water mark)**:
   - Both server and desktop pumps enforce a `1 MiB` (`1,048,576` bytes) send-buffer high-water mark.
   - When a destination socket's queued write buffer reaches `1 MiB`, reading on the source socket
     pauses and resumes cleanly once the write buffer drains, preventing unbounded memory growth under
     slow clients or large responses.
6. **Local listener isolation (`LoopbackTunnelManager`)**:
   - All local forward and SOCKS5 listeners bind strictly to `127.0.0.1` (never `0.0.0.0` or `::`).
   - Forwarded ports cap concurrent connections (`64` per forward) and refuse same-machine loopback
     forwarding via a random nonce probe (`sharesLoopback`), preventing infinite forwarding loops.
   - Before binding a default local forward to `127.0.0.1:<remotePort>`, the manager probes whether
     `::1:<remotePort>` or `[::]:<remotePort>` is already served over IPv6; if so, it chooses an
     ephemeral port (`0`) instead so an existing local IPv6 listener cannot shadow `localhost:<remotePort>`.
   - Incoming local connections verify same-UID ownership before opening any tunnel or forwarding
     traffic so other local OS users cannot ride this user's peer tunnel:
     - On Linux, via `/proc/net/tcp` and `/proc/net/tcp6`.
     - On macOS, via `/usr/sbin/lsof -nP -iTCP@<clientAddr>:<clientPort> -F un` matching the exact
       `n<client>-><listener>` socket and `u<uid>` against `process.getuid()`, failing closed if
       `lsof` fails, times out, or omits the socket.
   - SOCKS5 preview session routing permits only loopback targets (`localhost`, `*.localhost`,
     `127.0.0.0/8`, `::1`), rejects all non-loopback targets (`REPLY_NOT_ALLOWED`), uses
     `proxyBypassRules: "*,<-loopback>,169.254.0.0/16,fe80::/10"`, and redirects `0.0.0.0`/`[::]` to
     `localhost` (cancelling `ws:`/`wss:` to unspecified addresses).

## Desktop IPC contract (`IPlatformService`)

All channels sit behind Main's IPC sender gate and validate renderer arguments with Zod schemas
defined in `@orvlet/shared/preview-tunnel`:

- `listPeerPortForwards(): Promise<PeerPortForward[]>` (`PlatformChannels.PeerPortForwardsList`)
- `openPeerPortForward(request: OpenPeerPortForwardRequest): Promise<PeerPortForward>`
  (`PlatformChannels.PeerPortForwardOpen`)
- `closePeerPortForward(request: ClosePeerPortForwardRequest): Promise<void>`
  (`PlatformChannels.PeerPortForwardClose`)
- `mapPeerPreviewUrl(request: MapPeerPreviewUrlRequest): Promise<MapPeerPreviewUrlResult>`
  (`PlatformChannels.PeerPreviewUrlMap`)
- `onPeerPortForwardsChanged(handler: (forwards: PeerPortForward[]) => void): () => void`
  (`PlatformChannels.PeerPortForwardsChanged`)

Main also exposes `LoopbackTunnelManager.routePreviewSession({ environmentId, session, tunnelled })`
for Electron preview partitions that render remote `localhost` pages with native origin preservation.

## User interface

- **Settings → Remote control → Connection**: `Preview loopback tunnel` switch (`enablePreviewTunnel`,
  off by default), disabled with administrator explanation when locked or blocked by managed policy.
- **Settings → Remote control → Environments**: each saved peer environment card includes a
  **Forwarded ports** section to forward a remote port (`1..65535`), map and open a remote loopback
  URL (`http://localhost:<port>/…`) via `mapPeerPreviewUrl`, inspect active
  `localhost:<remotePort> → http://127.0.0.1:<localPort>` mappings, open a forwarded URL, or stop a
  forward. Notes clearly when the active route lacks `terminal:operate`.
- **Preview pane menu (`BrowserLocalServersMenu`)**: lists active forwarded remote peer ports so a
  user can open any forwarded peer dev server directly inside an embedded Preview tab.

## Failure semantics

- Removing a saved peer environment closes all of its active local port forwards and SOCKS5 listeners
  immediately.
- Stopping Remote Control or quitting Orvlet closes all active server tunnels and client forwards.
- If a remote peer becomes unreachable, local forward connections fail closed without falling back
  to local services on this machine.

## Verification

Automated Node integration tests (`tests/preview-loopback-tunnel.test.ts`, ephemeral `127.0.0.1:0`
servers only, zero external network):

- HTTP and WebSocket traffic round-trip cleanly through `LoopbackTunnelManager` ↔ pinned HTTPS
  `RemoteControlController` / `PreviewTunnelServer` ↔ mock local HTTP & WebSocket servers.
- `mapPreviewUrl` rewrites remote loopback URLs to ephemeral local loopback ports and serves them.
- SOCKS5 session proxy (`routePreviewSession`) routes loopback targets through the tunnel and
  refuses non-loopback hosts.
- `servedPort` loopback SSRF refusal and invalid port (`0`, `65536`, non-numeric) refusal.
- Missing `terminal:operate` scope refusal (`403`), including linked environments.
- Unreachable remote port pre-upgrade refusal (`403` + `x-orvlet-tunnel-port-refused: 1`).
- Fail-closed disabled setting, unreadable policy, and live managed-policy kill-switch immediately
  terminating active open tunnel connections when `enablePreviewTunnel` flips to `false`.
- Pinned certificate mismatch rejection before credentials are sent.
- Same-machine `sharesLoopback` detection and refusal.
- Backpressure pause/resume behavior across the bounded high-water mark without data loss.

Real Electron `<webview>` rendering across two physical machines over LAN/Tailscale is verified
separately during desktop manual acceptance and is not claimed by unit/integration tests.
