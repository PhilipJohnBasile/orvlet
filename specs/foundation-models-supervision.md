# Apple Foundation Models process supervision

Electron Main owns the optional on-device helper process from the moment it is spawned, including the interval before it announces readiness. The helper owns inference; it does not own workspace state, tool approvals, or user files. The existing provider adapter continues to connect to the loopback endpoint selected in local provider settings.

## Lifecycle

- Startup is best effort. A missing executable, spawn failure, early exit, or readiness timeout leaves the optional provider unavailable; none of these cases may fabricate a ready endpoint or start a replacement service.
- Readiness is derived only from the owned child's startup message. A different process already listening on the same port does not prove this child started.
- Main retains cancellation ownership while executable access and readiness are pending. An accepted application quit cancels pending startup and joins helper termination in the existing shutdown barrier. A canceled quit leaves the helper running.
- Termination is idempotent. Send SIGTERM to the owned child, wait for its exit, and use SIGKILL after a bounded grace period if it remains alive. The shutdown promise resolves only after an observed child exit and rejects after its final bounded deadline if exit cannot be confirmed.
- Startup failure must await the same termination path. Never leave an unready helper orphaned when a window or application closes.
- The helper listens only on the address it is given (`--host`, `127.0.0.1` by default), never on every interface, so the on-device model is not served to the local network.
- A helper that cannot bind its address exits at once with status 3 and says why on stderr, instead
  of waiting until the readiness deadline; the supervisor logs early exits and a missed deadline.
- Child output is a byte stream: a readiness message split across stdout chunks must be recognized without accumulating an unbounded output buffer.

## Port and endpoint

Every desktop instance owns its own helper; no instance ever depends on a helper another instance
started, because that helper disappears when its owner quits (decided 2026-09-25, after a test
instance holding port 18090 left the user's instance with no helper of its own and its requests
served by, then refused by, another instance's helper).

- Main asks the helper for a port: `ORVLET_FOUNDATION_MODELS_BRIDGE_PORT` when set (1-65535, used
  as is), otherwise 18090. When the helper cannot bind 18090 it exits with status 3 and Main starts
  it once more with port 0, a free loopback port the system assigns; this is logged. Main does not
  probe the port itself: a probe and a later bind leave a window in which two instances starting
  together both see 18090 free.
- The published endpoint is the port the helper reports in its readiness line
  (`listening on <host>:<port>`, decided 2026-09-26 after a verifier found that two instances
  starting together could both publish 18090). Main publishes it as
  `ORVLET_FOUNDATION_MODELS_BASE_URL` in its environment AND writes it atomically to a per-instance
  `0600` runtime state file named by `ORVLET_FOUNDATION_MODELS_STATE_FILE` (created before the first
  Host spawns), so every Host, scheduler and agent process — including ones started before the
  helper finishes binding or before a crash-recovery restart — resolves this instance's live
  endpoint and bearer token without blocking window launch. Until ready, and whenever this instance
  has no helper, the state holds `unavailable`. A value inherited from a parent process is replaced
  first; it belongs to another instance.
- Main starts the helper asynchronously in the background and does **not** block creating the first
  window (`ensurePrimaryWindow`) waiting for helper readiness.
- **Request authentication and origin/host gating.**
  - The helper validates the HTTP `Host` header on every request and rejects any non-loopback host
    (`127.0.0.1`, `localhost`, `[::1]`) with HTTP `403` (`invalid_host`) to block DNS rebinding.
  - The helper rejects any request carrying a non-empty `Origin` header with HTTP `403`
    (`cross_origin_forbidden`) so browser pages cannot invoke the loopback bridge via cross-origin
    requests.
  - Supervised desktop launches pass `--auth-stdin` and deliver a fresh random 32-byte per-process
    bearer token on stdin (never in argv, environment variables, or stored provider config). When
    `--auth-stdin` is active, the helper requires a matching `Authorization: Bearer <token>` header
    (constant-time comparison) on every route and returns HTTP `401` (`unauthorized`) otherwise.
    Standalone CLI/test invocations without `--auth-stdin` keep working without a bearer header.
  - `POST /prewarm` for `apple-private-cloud-compute` checks `hasPrivateCloudComputeEntitlement()`
    and returns HTTP `403` (`private_cloud_compute_entitlement_required`) when the binary lacks the
    entitlement, matching `/v1/chat/completions`.
- **Crash recovery.** If a supervised helper exits unexpectedly after reporting readiness (and
  shutdown has not been requested), Main marks the runtime state `unavailable`, waits using
  `@orvlet/shared/restart-backoff`, and relaunches the helper with a fresh per-process bearer token,
  publishing the new endpoint and token to `ORVLET_FOUNDATION_MODELS_STATE_FILE` and
  `ORVLET_FOUNDATION_MODELS_BASE_URL` once ready.
- Stored configuration keeps the catalog's well-known endpoint `http://127.0.0.1:18090/v1`, so older
  builds read it unchanged. Model requests and model discovery addressed to a loopback URL on port
  18090 (any of `127.0.0.1`, `localhost`, `[::1]`, any path) use the published endpoint instead,
  keeping the configured path (`@orvlet/shared/foundation-models-endpoint`).
- When the published value is `unavailable` (or anything that is not a loopback HTTP URL), such
  requests are never sent to the stored 18090 URL, where another instance's helper may listen: a
  model request fails, not retried, with "Apple Foundation Models are not running in this window
  ...", and model discovery reports the same message. A process that no desktop instance started
  (the standalone CLI) has no value and uses the configured URL unchanged.
- When the helper does not start or is stopped, Main publishes `unavailable` for processes started
  later. Processes already started keep the endpoint and their requests fail as unreachable; they
  never fall back to a helper another instance owns.
- `ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE=1` (also `true`, `yes`, `on`) starts no helper and
  publishes `unavailable`, for test instances that must not touch the on-device model.
- The helper ignores `ORVLET_FOUNDATION_MODELS_PORT` and `ORVLET_FOUNDATION_MODELS_HOST` from Main's
  environment; the supervisor's choice is passed as arguments.

Several instances therefore run several helpers at once. They share Apple's single on-device model,
which the system schedules; one instance quitting ends only its own helper.

## Validation

Behavior tests use owned subprocess fixtures to cover cancellation before readiness, readiness split across chunks, startup timeout, spawn failure, and a child that ignores SIGTERM; port planning and endpoint resolution are covered without a helper, and two supervisors starting
at once against a stand-in helper with the real helper's bind contract must each publish the port
their own helper bound. Packaged acceptance separately checks real app shutdown and process ownership; unit tests do not qualify Apple model inference.

## Model variant and advanced options

On macOS versions that expose the on-device model variant, the bridge reports the framework's
`variant.displayName` as `variantDisplayName` in health and the on-device model entries.
The provider's advanced disclosure describes the separate content-tagging model and explicit
helper-launch opt-ins for permissive transformations and local feedback attachments. The helper
retains bearer authentication. Settings does not read the private bridge state or its token.
