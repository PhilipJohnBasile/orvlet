# Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052)

Clean-room behavior spec. Every feature here is **off by default**, local-first, and uses no hosted relay,
account or vendor service. Workspace identity (`workspaceIdentity?.trim() || workspacePath`) is never derived
from a route; a route only says how to reach a machine. Owner/lease routing, tool permissions and CommandInbox
ordering are unchanged: a peer or scoped client reaches the same relay path the phone page uses.

## Transport

A saved **environment** is another Orvlet app that has Remote control on (`specs/remote-control.md`). The client
(this app's Main) talks to it over the same pinned HTTPS API. The pin is the SHA-256 certificate fingerprint the
host shows in Settings; a route whose certificate differs is refused (never trusted on first use silently).
Route kinds are labels: `lan`, `tailscale`, `vpn`, `public`, `ssh` (an address a forwarded port exposes) and
`relay` (a relay the user runs). All are HTTPS to a pinned certificate; no vendor relay exists.

## Routes (rows 3024, 3064)

- An environment holds an ordered list of routes. Each route has an id, kind, host, port, source
  (`manual` or `learned`) and, for a learned route, the id of the route that taught it. An optional
  per-route credential (token and grant) lets pairing on one route differ from another (for example a relay).
- **Connect**: try routes in saved order; each gets a bounded probe (`GET /api/v1/session`, 2.5 s). A route
  that does not answer is skipped and the next is tried. The first answer is **In use**.
- **Recheck**: earlier routes than the one in use are probed again on network change (interface signature
  change), on app resume (power resume / window focus after sleep) and periodically, but a periodic recheck runs
  at most once a minute. When an earlier route answers the client moves back to it. The 10 s interface-change
  poll and 60 s periodic recheck timers (`PeerNetworkWatcher`) are armed only while at least one watchable
  environment exists (a paired peer environment, or a linked environment whose link is active while environment
  links are enabled). With zero paired peers, or when only disabled/revoked/expired links exist, zero timers run;
  adding a peer or enabling links re-arms the watcher immediately.
- **Manage**: add, reorder, remove and inspect (kind, address, source, last answered, last failure, status,
  the permissions of that route). Only the route in use shows its permissions.
- **Learned routes**: every successful session reply lists the host's current LAN and Tailscale addresses.
  The client adds them as learned routes after the route that answered, updates them when the host's addresses
  change (a vanished address disappears) and refuses to remove a learned route by hand; removing the route
  that taught it removes them.

## Scoped grants (row 3063)

16 scopes: `orchestration:read`, `orchestration:operate`, `settings:write`, `providers:manage`,
`environment:maintain`, `preview:operate`, `diagnostics:read`, `terminal:read`, `terminal:operate`,
`source-control:write`, `filesystem:read`, `filesystem:write`, `access:read`, `access:write`, `relay:read`,
`relay:write`.

- Pairing (Settings → Remote control → Pair a device, and the `orvlet environment pair --scope <s>` CLI) takes
  repeated scopes. Any scope given **replaces** the default; omitting every scope grants every permission, and
  the UI says that this includes access management (`access:write`).
- `terminal:operate` and `orchestration:operate` can start work that mints any scope, so a grant that holds
  either is shown as "can act with any permission"; a narrower client omits both.
- Re-pairing replaces the stored grant; reconnecting never changes it.
- The host enforces scopes per request using a deny-by-default route scope table (`specs/remote-control.md`,
  "Scoped grants and peer environments"): `orchestration:read` reads tasks, provider limits, offline pull
  requests, shared artifacts, resources and read-only source-control lookups; `orchestration:operate` is needed
  to approve, deny, answer, reply, stop, start, upload or suggest artifact changes; `diagnostics:read` reads
  usage totals; `source-control:write` is needed for mutating source-control actions. A device paired before
  scopes existed keeps its old capability set (read + operate).
- Grouped checkouts: shared settings may change only when the client holds `orchestration:operate` for **every**
  member environment of the group.
- A direct client's scopes are separate from what a task's agent may do: a grant never raises an agent's
  approval level, and high-risk approvals still require the Mac.

## Links (rows 3026, 3027)

- Off until **Allow environment links** (Settings → Experimental / Labs) is on, on both machines. While off the
  host refuses link requests and starts no work over a link.
- A link is made with a pairing code and an **access ceiling**: `full` (`orchestration:read`,
  `orchestration:operate`, `diagnostics:read`, `source-control:write`), `limited` (`orchestration:read`,
  `orchestration:operate`) or `read` (`orchestration:read`). A link never holds settings, terminal,
  filesystem or access scopes.
- On the host the link shows as an outside agent ("Linked environment <name>"); threads it starts are marked
  with the originating machine.
- Below `full`, the link may change only threads it started, and project setup scripts are skipped for its tasks.
- Either side may revoke; the link expires 30 days after it was made.
- A delegation from a thread in a managed worktree project names the **parent** project (its folder name), not the worktree
  folder: the other machine knows the repository. Naming a project by id (`projectId`) is unaffected.
- **Delegate** (row 3027): an agent calls `delegate_task` with a target environment and optional project; the task
  runs there as an ordinary thread, the parent wakes with the result, delegations are journaled on disk so they
  survive a restart, and a revoked or removed link fails the task with that reason. On delivery the parent task is
  resumed before the result is sent, because after an app restart its session target is not loaded yet; a resume
  failure does not suppress the send.

## Phone cycle host (row 3221)

A paired phone's **Cycle host** command moves the phone page between this Mac and each saved
environment connected on it (`specs/remote-control.md`, "Cycle host"). The phone stays paired to
this Mac; this Mac relays each task request to the chosen environment over the route in use with
its own sealed token, after re-checking the phone device's grant here and this Mac's grant there
on every request. The token never reaches the phone, no task list is cached or merged, and an
environment that is removed, disconnected or narrowed refuses the next relayed request.

## Placement and usage (rows 3025, 3065, 3068)

- With two or more environments connected, auto-balance for new drafts picks an eligible machine from CPU and
  memory (host-reported); each machine is Normal, Prefer, Less often or Manual only. The choice is stable per
  draft, can be overridden, and never moves an existing thread. If no resource data or no eligible machine,
  the composer requires a manual choice. Preferences are not traffic percentages.
- **Branch or worktree keeps the machine (row 3065).** A draft's machine belongs to the draft, not to a folder. When
  **New worktree task…** creates a worktree from a draft, or the header's worktree list opens one, the worktree opens as its own project and its composer continues
  the originating draft's placement (same draft id, so the same stable choice, including a manual override); it does not
  place a new draft. A draft sent to another machine names the parent project (not the worktree folder). Selecting
  an existing worktree project from the sidebar is a different draft and is placed again. An existing thread never moves.
- Usage aggregates every connected environment, marks scanning ones as updating, filters by environment, and
  never estimates missing tokens: an unavailable reader shows a notice and no partial total. Each host answers
  from its own Main-side reader (`createLocalUsageReader`, `peerEnvironmentsMain.ts`): the native history files
  of the agents on that machine (Claude Code, Codex, OpenCode, Pi), read under that host's home. The first
  answer while a scan runs is `scanning` (the figure shows dimmed as updating); a later answer is the recorded
  total. The reader accepts an explicit home so a second instance on the same disk reports its own history,
  never the first instance's.

## Source-control routing (row 3052)

Each environment may share its source-control access as `read` or `act`. Both the original and the answering
environment must enable it. A verified credential result stays usable for 10 minutes during an outage. An action
whose outcome is uncertain is never retried automatically elsewhere. No credential leaves its machine.

Server-side authority on the answering host (`POST /api/v1/source-control` and `GET /api/v1/source-control/status`):

- The answering controller is the sole policy owner and checks **before** verifying credentials or running `gh`:
  1. **Environment links enabled:** the host's Labs switch (`linksEnabled()`) must be on (`403`, `deniedCode: "links-disabled"`).
  2. **Active link identity:** the calling device record must carry an active, non-expired `device.link`
     (`403`, `deniedCode: "not-linked"` or `"link-expired"`). Plain phones or unlinked paired devices cannot call
     routed source-control endpoints.
  3. **Stored scopes and link ceiling:** read-only operations (`pr-view`) require `orchestration:read`; every
     mutating operation (anything other than `pr-view`, such as `pr-comment`) requires both `source-control:write`
     and a `full` link ceiling (`403`, `deniedCode: "insufficient-scope"` or `"insufficient-link-access"`).
  4. **No caller escalation via `originalLevel`:** the server derives `permittedLevel` from the stored link access
     and scopes (`"act"` only for an active `full` link holding `source-control:write`, `"read"` for an active link
     holding `orchestration:read`, `"off"` otherwise). Caller-supplied `request.originalLevel` may only narrow the
     effective level below `permittedLevel` and can never escalate a `read` or `limited` peer to mutating actions.
- Defense in depth: `createGhSourceControl.run()` re-checks the host's own sharing level (`off` / `read` / `act`)
  before invoking `gh` and fails closed on unsupported operations.

## Host-header multi-name resolution

The HTTPS listener preserves strict DNS-rebinding protection while allowing legitimate multi-address
routes to the same pinned host (`packages/services/src/remote-control/peerHostResolution.ts`):

- **Accepted `Host` values:**
  1. The listener's exact bound `address:port` (`expectedHost`).
  2. Validated SAN entries (`IP` and `DNS`, never wildcards) parsed from the listener's active pinned
     X.509 certificate (`subjectAltName`), matched strictly at the listener's actual bound port
     (`<sanHost>:<boundPort>`, or bare `<sanHost>` when bound on `443`). Generating a new
     certificate embeds this Mac's active LAN/Tailscale interface addresses alongside the bound
     address and `localhost`/`127.0.0.1`; existing valid certificates are never silently resealed on
     restart.
  3. The active Tailscale HTTPS `.ts.net` name while published (`setExtraHost`).
  4. User-configured `allowedHosts` entries (up to 8 exact `host[:port]` names in Settings → Remote
     control → "Other names this Mac answers to") for SSH forwards, custom DNS names, or a
     user-owned relay. An entry with an explicit port matches only that port; a bare hostname matches
     default HTTPS (`443`) and the bound port.
- **Refusal and Origin invariants:**
  - Trailing DNS dots and uppercase host characters are normalized before comparison; default `:443`
    is normalized for HTTPS bare hostnames.
  - Any unknown, wildcard, malformed, or unlisted `Host` is refused with `421` (HTTP and WebSocket
    upgrades alike).
  - `Origin`, when present, must match the exact `https://<requestHost>` the request arrived on
    (never another allowed host on the same listener), otherwise `403`.

## Transitive peer pairing brokering

A machine (`Machine A`) that holds an active, non-expired `full` link to `Machine B` may request a
short-lived, single-use pairing code on `Machine B` (`POST /api/v1/peer/pairing-broker`) so another
client or `Machine C` can pair or link to `Machine B` without copying long-lived credentials:

- **Ownership and authority:** `RemoteControlController` on the answering host (`Machine B`) is the
  single serialized owner of brokered codes (`TransitivePairingBroker`). Brokered codes live only in
  memory, are cleared on listener stop/disable, and are independent from the interactive Settings
  pairing session.
- **Strict eligibility checks (fail-closed `403` before minting):**
  1. Host `linksEnabled()` must be `true` (`deniedCode: "links-disabled"`).
  2. Administrator / managed policy must permit remote access and transitive pairing
     (`deniedCode: "policy-forbidden"`).
  3. Caller must be an authenticated, active, non-revoked, non-expired linked environment with
     `device.link.access === "full"` (`deniedCode: "not-a-full-access-link"` or `"link-expired"`).
     Direct phones, `read` links, and `limited` links are always refused.
- **Scope attenuation:** Effective scopes are strictly computed as
  `requestedScopes ∩ callerScopes ∩ policyCeiling` (for `purpose: "peer-link"`, further capped by
  `LINK_ACCESS_SCOPES[effectiveLinkAccess]`). A caller can never mint scopes it does not itself hold
  or scopes disallowed by managed policy. An empty intersection is refused (`deniedCode: "no-scopes"`).
- **TTL and single-use redemption:** Brokered codes expire after **3 minutes** (`180_000 ms`). They
  are redeemed through `POST /api/v1/pair` using constant-time hash comparison and the same per-source
  lockout limits. Redemption deletes the code synchronously before any `await`, so concurrent
  attempts can never redeem the same code twice.
- **Audit and zero-secret logging:** Issuing and redeeming brokered codes record sanitized activity
  entries (`action: "broker-pair"` / `"pair"`) naming only the brokering machine and outcome — never
  the pairing code, device token, or private key.
- **Outgoing topology summary (`GET /api/v1/peer/links`):** While `linksEnabled()` is `true`, an
  authenticated caller holding `orchestration:read` may read the host's non-secret outgoing peer
  link summaries (`id`, `name`, `hostName`, `fingerprint`, `addresses`, `connected`, `link`) so the
  client topology map can display transitive reachability edges without exposing any token or secret.

## Batch linking of multiple peer environments

Settings → Remote control → Environments provides a **Link several…** workflow
(`LinkSeveralEnvironmentsDialog`) for linking multiple peer environments in one operation (as well as
initiating a transitive link through a connected `full`-access peer):

- Each selected target is linked independently with per-machine progress (`pending` → `linking` →
  `linked` | `failed`) and plain-English failure reasons.
- Partial failures never abort remaining targets; succeeded targets settle cleanly while failed
  targets stay selected so a single retry re-attempts only the failed machines.
- Pairing codes are transmitted only over the pinned-certificate HTTPS connection to the target peer
  and are never persisted or logged.

## Sliding auto-renewal of peer links and DPoP client sessions

Active peer links and DPoP-bound direct client sessions renew smoothly while actively used, without
weakening revocation or permitting unbounded lifetimes (`peerSessionRenewal.ts`):

- **Peer links:** Each link starts with a 30-day window (`LINK_LIFETIME_MS`) and a hard absolute
  ceiling of 180 days from initial pairing (`PEER_LINK_MAX_LIFETIME_MS`). On authenticated traffic
  (or explicit `POST /api/v1/session/renew`) when remaining lifetime is below 50% of the 30-day
  window, the host extends `expiresAt` to `min(now + LINK_LIFETIME_MS, maxExpiresAt)`.
- **DPoP-bound direct client sessions (RFC 9449):** Direct clients that pair with a valid `DPoP`
  proof (`ES256` or `EdDSA` public JWK, never containing private key material) bind their device
  record to the RFC 7638 JWK thumbprint (`jkt`). Authenticated requests must use
  `Authorization: DPoP <token>` with a fresh `DPoP` proof matching `htm`, `htu` (normalized
  `https://host/path`, query and fragment dropped), `iat` (±60 s skew, in either direction),
  `ath` (SHA-256 token hash), and a non-replayed `(jkt, jti)` tracked in a bounded replay cache
  (5-minute retention, at most 4,096 entries; consumed only after the signature and claims verify).
  A missing, malformed, unsigned, oversized, private-key-bearing or unknown-algorithm proof is
  refused with `401` before any renewal decision. Each DPoP window lasts 1 hour
  (`DPOP_SESSION_TTL_MS`), bounded by a 30-day absolute ceiling
  (`DPOP_SESSION_MAX_LIFETIME_MS`), and slides forward on authenticated traffic or explicit renewal
  when remaining TTL drops below 50%.
- **DPoP key rotation:** `POST /api/v1/session/dpop/rotate` lets a bound direct client move to a new
  proof key without re-pairing. The request itself is authenticated by the current key (the normal
  `Authorization: DPoP` path); non-DPoP sessions are refused immediately with `400` before validating
  the body proof, touching the replay cache, or recording auth failures. The body carries the new
  public JWK and a second, independent DPoP proof signed by the new key over the same `htm`, `htu`,
  `ath` and a fresh `jti`. Rotation runs inside `RemoteControlController.serialize()` with a strict
  Compare-And-Swap (`current.dpop.jkt === expectedJkt`, where `expectedJkt` is the key that
  authenticated the caller): if two concurrent rotations race from the same prior key (`K1 -> K2`
  and `K1 -> K3`), only the first commits and the stale second request fails with `409` instead of
  overwriting `K2` or rolling back. A signed-out/missing or revoked/expired device returns `401`; a
  public key that is absent, private, malformed, or identical to the current key returns `400`; a
  proof whose `jkt` does not match the submitted key or a replayed proof returns `401`. Rotation
  never extends `expiresAt`, never raises the absolute ceiling, and never changes scopes or the
  link; after it commits the old key is refused and only the new key verifies. The change is
  persisted atomically with an audit entry that contains no key material.
- **Revocation fence & atomic persistence:** Expired or revoked grants are never renewed (returned
  `401` immediately). Every renewal runs inside `RemoteControlController`'s serialized queue,
  re-verifies the device is still present and not in the revocation fence before persisting
  atomically through `RemoteControlStore`, and returns the updated expiry via the
  `X-Orvlet-Session-Expires-At` header and `/api/v1/session` payload. The client (`PeerEnvironmentService`)
  adopts strictly newer expiries for active non-revoked links and persists them atomically, then
  keeps using the same active route and socket: an automatic renewal is never treated as a
  disconnect, never re-probes routes, and never drops the live peer session. The client never
  invents an expiry, never adopts an older one, and never adopts one for a revoked or expired link.

## Read-only remote thread browsing with one-click Connect

A client can inspect a linked peer environment's active threads read-only without mounting full write
sessions, watches, or terminals:

- **Host endpoint (`GET /api/v1/peer/threads`):** Requires `orchestration:read`. Projects the host's
  reported tasks through `projectPeerReadOnlyThreads` (`peerReadOnlyThreads.ts`), returning at most
  100 sanitized summaries (`threadId`, `title`, `workspaceIdentity`, `status`, `updatedAt`, `remote`,
  optional `project`).
- **Main IPC (`listRemoteThreadsReadOnly`):** Exposed via `PlatformChannels.PeerListRemoteThreadsReadOnly`
  and `IPlatformService.listRemoteThreadsReadOnly(environmentId)`. Fetches over the pinned active
  route, validates every field strictly, and qualifies each thread's workspace identity under its
  owning peer environment (`peer:<environmentId>:<workspaceIdentity>`) while preserving the host's
  `workspaceIdentity?.trim() || workspacePath` boundary so two machines with identical local paths
  never merge state.
- **Explicit Connect:** Browsing never starts write sessions, watches, or actions. Clicking
  **Connect** on a peer or thread is an explicit user gesture that ensures the peer connection is
  active and hands off the `(environmentId, threadId, workspaceIdentity)` tuple to the interactive
  session boundary.

## Interactive Machine Topology Map UI

Settings → Remote control → Environments includes a `SegmentedControl` toggle between **Topology
map** and **List** view (`packages/ui/src/settings/peer-map/`):

- **Pure layout & graph engine (`environmentsMapLogic.ts`):** Builds a deterministic 3-column
  topology graph (This Mac → direct peer environments → transitive peer targets, deduplicated when a
  transitive target is also saved directly), computes SVG Bezier edges, pan/zoom/fit transforms,
  1-hop neighborhood highlighting, search matching, and link health summaries with zero I/O or React.
- **Interactive canvas (`EnvironmentsMap.tsx`):** Displays This Mac, linked peer machines, live
  reachability dots + text, access ceiling badges (`Full`, `Limited`, `Read only`, `Paired`), direct
  route edges, and dashed transitive reachability edges, with search, pan, zoom, and keyboard
  selection using `DESIGN.md` semantic tokens only.
- **Inspector drawer (`EnvironmentInspectorDrawer.tsx`):** Opens on node click to show route status,
  link expiry, **Renew link** / **Revoke link** / **Reconnect** controls, transitive link initiation
  for `full`-access peers, and the **Read-only threads** preview list with explicit **Connect**
  actions.

## Verified limits (what the checks do and do not cover)

- Host-header multi-name resolution covers the bound address, SAN-verified certificate IPs/DNS names
  at the bound port, Tailscale HTTPS `.ts.net`, and up to 8 user-configured `allowedHosts` entries
  (verified over real pinned HTTPS listeners including unknown-host `421` refusal and cross-host
  `Origin` `403` refusal). Wildcard SANs are never accepted.
- Transitive pairing brokering, sliding peer/DPoP session renewal, and read-only remote thread
  browsing are verified end-to-end against real in-process pinned HTTPS listeners with injected clocks
  and fake encryption; real multi-Mac LAN/Tailscale hardware tests remain unrun in unit CI.
- `tests/peer-environments-row3261-dpop-renewal.test.ts` runs two real instances over live
  `https://127.0.0.1`: it pins the host certificate, refuses a second host whose certificate does not
  match the pin (before any pairing code or token is sent), completes the initial handshake, accepts
  proofs inside the ±60 s skew window and refuses proofs outside it, refuses a replayed `(jkt, jti)`,
  slides an expired-half DPoP window and its peer link, rotates the DPoP key (old key refused, new
  key accepted, expiry unchanged), and proves the linked environment stays connected on the same
  active route when its expiry is renewed automatically.
- The re-check on a network change uses a poll of the interface list (10 s); it is exercised with a fake interface
  list, not a real network change. Returning to the app uses the power-resume and window-focus events.
- `delegate_task` as an agent tool, the wake-up of the parent thread, the composer's machine chip for
  auto-balance, and `orvlet environment pair --scope` are not built. The pieces they need (durable delegation
  journal, placement decision, usage aggregation and the scope catalogue) are. The Main-side usage reader is
  built (above).
- Routed pull requests are proven with a fake GitHub CLI runner; no real account was used.
- Labs: the switch lives in Settings → Experimental and beside the environments (Main-held state, not an app
  settings key), and is off by default.
- Loopback preview tunneling and remote environment port forwarding over the same pinned-certificate HTTPS
  peer transport are specified in `specs/preview-loopback-tunnel.md` (opt-in `enablePreviewTunnel`,
  requires `terminal:operate`, fail-closed managed-policy live kill-switch, `servedPort` SSRF guard, and
  local `LoopbackTunnelManager`).

### Pairing from the command line (row 3063)

`orvlet remote pair [--scope <permission>]...` asks the running app, through the local bridge ("Use Orvlet from other apps"), to open a
remote-control pairing session. Repeated `--scope` values replace the default grant and must be names from the scope catalogue; an
unknown name is refused before anything is sent. With no `--scope` the paired device gets every permission and the command says the
grant includes access management (`access:read`, `access:write`). The app refuses when remote control is off. The code is the
same one Settings shows; it expires like any pairing code.
