# CLIProxyAPI hub as a read-only limits source (row 3120)

## Goal

Settings can add a user-run CLIProxyAPI hub: an HTTP base URL and a management key. The key is
held by the Host's OS-backed credential store, never by the settings file. The limits view can then
show the accounts the hub reports and the usage windows those accounts reported, read-only.

This is not Orvlet billing, a subscription, a plan, an entitlement or a local meter. Every number
comes from the hub or from the provider through the hub. Orvlet does not estimate, pool, bill,
redeem or reset anything. **Reset-credit redemption is not included**: there is no redemption
operation, no reset request and no `Use reset` action. (The hub's own routing cooldown reset is a
different, destructive operation and is not called either.)

The source is off by default and is read only when the user chooses **Connect** in Settings or
**Refresh hub limits** in the limits view. Opening Settings, opening the limits view, saving the
settings and refreshing the agent's provider rate limits never contact the hub. There is no
background poll, no retry and no fallback request to another endpoint.

## Ownership and storage

- The window's Local Host owns the settings file and the credential-store key. `Main` owns no hub
  state and starts no process for it. The renderer reads through `ISystemService` and keeps only
  the result of the read it asked for in memory.
- Settings file: `<config dir>/cliproxy-hub.json`, shaped
  `{ "version": 1, "enabled": boolean, "url": string }` and validated when read. A missing file is
  the default `{ enabled: false, url: "" }`. A corrupt file is reported, not overwritten, and no
  request is made.
- Management key: credential store key
  `cliproxy-hub:<encoded origin>:management-key`. It is scoped to the URL's origin, so a settings
  file that points an existing hub at another origin cannot attach the saved key there. The key is
  never written to the settings file, returned by a view, logged, or included in an error.
- The key is saved only through the Host's credential service. Changing the hub URL to another
  origin requires entering the key again; the key saved for the old origin is deleted after the
  new settings and key are written. Removing the hub deletes the settings entry and the key for
  the current origin. Removal never touches provider creds, task data or other credential keys.

## URL and request rules

- `http://` and `https://` only. A URL with a user name, password, query or fragment is refused.
  A URL ending in `/v8/management` or `/v0/management` is accepted as the hub base by removing
  that suffix. Other paths are kept as a reverse-proxy prefix. Trailing slashes are removed.
- Every request is a `GET` with `Authorization: Bearer <management key>`, `Accept:
  application/json`, `redirect: "error"` and a 10 s timeout. No other header carries the key.
  A redirect is refused before it is followed; no request is sent to the redirect target.
- The API is the current CLIProxyAPI v8 management API
  (`https://help.router-for.me/management/apiv8`, source
  `internal/api/server_management_v8.go` in `router-for-me/CLIProxyAPI`):
  1. `GET <base>/v8/management/credentials` lists accounts. It returns
     `{ observed_at, files: [{ id, auth_index, name, provider, label, status, disabled,
     unavailable, email, quota: { observed_at, signals }, model_quotas, quota_plugin_id }] }`.
     `quota.signals` and `model_quotas[*].signals` are the provider's own passive observations
     (percent used, window length, reset).
  2. For an account that names a `quota_plugin_id`, one
     `GET <base>/v8/management/plugins/<id>/quota?auth_index=<auth_index>` reads the hub's
     normalized quota for that account. Its shape is
     `{ subscription?, summary?, groups: [{ displayName, buckets: [{ window, remainingFraction,
     resetTime, description }] }], serverTimeOffsetMs? }`.
  The client does not call any configuration, credential mutation, OAuth, model, chat, usage-queue
  or reset endpoint. No `POST`, `PUT`, `PATCH` or `DELETE` is made.
- If the v8 account list is absent (for example HTTP 404 or a non-v8 hub), the result says the hub
  v8 management API is unavailable; management may be disabled or unsupported. Orvlet does not fall back to an inferred endpoint or to
  `v0` shapes.
- A body is read up to 2 MiB and then refused. Response bodies are not echoed into errors.

## Normalization

`ProviderRateLimitWindow` (`packages/shared/src/provider-rate-limits.ts`) is the shared window
contract. Hub windows additionally use its optional `remainingFraction` (0..1) when the hub
reports a fraction instead of a limit/remaining pair. The existing formatter then prints
`<n>% left`. Nothing is invented:

- Codex passive signals (`X-Codex-Primary-*`, `X-Codex-Secondary-*`,
  `X-Codex-Additional-<name>-Primary-*`) use `Used-Percent` (0..100), `Window-Minutes`,
  `Reset-At` (Unix seconds) or `Reset-After-Seconds` plus the observation time, and `Limit-Name`.
  `remainingFraction = (100 - usedPercent) / 100`. A window without a valid used percent is not
  shown. The plan type is provenance text, not a window.
- Claude passive signals (`Anthropic-Ratelimit-Unified-5h-*`, `-7d-*`, `-7d_oi-*`) use
  `Utilization` (0..1) and `Reset` (Unix seconds or an HTTP/RFC 3339 timestamp). A window without
  a valid utilization is not shown.
- A plugin quota bucket uses `remainingFraction` and `resetTime` as sent. A bucket without a
  finite fraction in 0..1 is not shown.
- An account with no reported windows is still listed, with the note that the hub reported none;
  it is not treated as an error. A per-account plugin read failure marks its quota read unavailable
  while the other accounts remain visible.
- Each result names its source (`cliproxyapi-hub`), the hub base URL, the read time and, where the
  hub supplied it, the observation time. The limits view says the values are reported by the hub
  and are not Orvlet billing or entitlements. It never merges them into local usage statistics,
  cost or model prices.

## Protocol and interface

`ISystemService` gains optional methods so older hosts hide the feature:

- `getCliProxyHubSettings(): Promise<CliProxyHubSettingsView>`
- `saveCliProxyHubSettings(update: CliProxyHubSettingsUpdate): Promise<CliProxyHubSettingsView>`
- `removeCliProxyHubSettings(): Promise<CliProxyHubSettingsView>`
- `readCliProxyHubLimits(): Promise<CliProxyHubReadResult>`

Updates are `{ enabled, url, managementKey?: string | null }`; `undefined` keeps a saved key and
`null`/`""` removes it. Enabling without a key is refused. Saving validates the URL and writes the
key before the settings file; a failed settings write restores the previous key. These calls are
Host-local; they are not sent to a remote workspace agent.

The Settings card is **Settings → Secrets → CLIProxyAPI hub**. It shows the URL, whether a key is
saved (never the key), an enable switch (default off), Save, Connect and Remove. Connect performs
the same single read as the limits view and reports the account/window count or the exact failure.

The limits view (`ProviderRateLimitsDialog`, opened by `/limits`) keeps its existing
provider-header section. When a hub is configured it adds a separate read-only section with a
**Refresh hub limits** button, the source/freshness line, and one entry per account. Nothing in
that section can reset, redeem, disable, sign in or change an account.

## Failure semantics

- Off or incomplete configuration: no request. The read result is `disabled` or `not-configured`
  with a plain reason.
- HTTP 401/403: `The hub refused the management key (HTTP 401).` No retry, no key in the text.
- Any other non-2xx: the status is named; the body is not shown.
- Redirect: `The hub answered with a redirect; redirects are refused.`
- Timeout/connect error: one attempt, then a fixed error without underlying exception text.
- Malformed or oversized JSON, or a file entry without a stable `auth_index`, is a failure for the
  read; a malformed individual account is skipped rather than guessed.
- A later failure does not delete the last successful windows the view already shows; the view
  marks them stale and shows the failure beside them.

## Migration boundary

No migration is required. Existing user data is untouched. The feature has no effect while its
settings file is absent or `enabled` is false. Deleting the settings file and the credential key
turns it off completely and removes the saved secret.

## Verification

- `packages/shared/test/cliproxyHub.row3120.test.ts`: URL normalization, origin-scoped credential
  key, Codex and Claude passive windows, plugin buckets, missing values not invented, the
  window formatter's `remainingFraction` line.
- `packages/services/test/cliproxyHub.row3120.test.ts`: a real loopback HTTP server that checks the
  exact bearer key; off-by-default (no request on view/save), account list, one plugin quota read,
  passive windows, 401, redirect refusal, malformed body, per-account failure, removal, key scoping,
  no plaintext key in the settings file, and the request log containing no reset or mutating call.
- `packages/ui/test/cliproxyHub.row3120.test.tsx`: the Settings card (no key shown, save/connect/
  remove), and the limits view's manual-only hub section (no read on open, one read per click,
  stale data preserved across failure, no reset/redeem control).
- Real hub acceptance remains a parent/owner run: a running CLIProxyAPI hub with at least one
  signed-in account and its management key. A local source-shaped server proves the client, not a
  real hub's provider data.

## Independent completion corrections

The Host serializes saves/removals with the existing file lock. Credential-store failures fail
closed with fixed English errors and no underlying exception text; a presence check is not a
resolved secret read. An explicit key removal while enabled is rejected. If a settings write
fails, every touched credential is restored to its exact prior stored value. Once settings commit,
old-key cleanup failure does not roll back the newly committed key. Clearing a URL uses Remove.
Reads take the same lock through completion, so save/remove cannot race a previous-origin read.

The renderer retains prior windows for an account whose plugin read fails on the same hub and
marks those retained windows stale; it never carries them across different hub URLs. Blank numeric
signals are absent, never zero. Untrusted hub text is bounded and any echoed management key is
redacted before crossing the Host contract. Read results carry only projected fields.

Primary source verification pins upstream revision e5e6ad1e1b91fc20ab9964e6fb22c0c269b9d882.
Both plugin GET and POST call fetchQuotaForPlugin, which invokes FetchQuotaByPlugin; GET is
not cache-only and the hub may query its provider. Orvlet calls GET only after Connect/Refresh,
never a reset/redemption operation. Missing provider observations honestly show no windows. HTTP 404 means the API is unavailable (including disabled
management), not proof of an old hub version. Parent runtime qualification remains required.

The generic renderer credential service rejects load/save/delete for the `cliproxy-hub:`
namespace. Only the Host hub service can access it; a UI knowing an origin cannot retrieve or
replace the management key through generic credential RPC. Removal restores the saved key if
the settings-file removal fails, so a failed removal remains reconnectable.

Saving rejects a URL containing the supplied or previously stored management key, including its
URL-encoded form. This prevents a key accidentally pasted into the path from reaching either the
settings file or a request URL. The only outbound management secret is the bearer header.

Window names are bounded to the shared 64-character presentation contract. Claude's `7d_oi`
suffix is displayed verbatim: this client does not infer that it represents overage or a plan.

Plugin IDs and account indices stay opaque. IDs are URL-encoded as path segments, without an
invented provider-name restriction. Exact dot segments and credential-redacted IDs are not
requested because they cannot safely identify a plugin route.

A manual read has one overall 20-second network deadline in addition to each 10-second request
limit, and admits at most 50 account reads (one list request plus at most 50 quota requests).
Exhaustion stops further admission and returns an explicitly incomplete snapshot with omitted
account count; the serialized Save/Remove operation can proceed after that bounded read.
Every unsuccessful result identifies the configuration URL admitted by the Host, or null when
unknown. Before refresh, Limits reconciles current settings; retained windows survive a failure
only when both admitted configuration and snapshot belong to the same enabled hub URL.

## Public composition acceptance evidence

`packages/ui/test/cliproxyHubComposition.row3120.test.tsx` mounts the production Settings and
Limits components through their real service hooks and public system-service implementation.
A disposable loopback management peer and an injected Host credential port prove actual Save,
local settings persistence without key plaintext, manual reported-window reads, same-hub stale
retention and Remove. Opening either view and saving initiate no management request. This is
synthetic Host/UI composition evidence, not genuine Electron RPC, OS keychain or upstream provider
interoperability evidence; those remain separately identified in acceptance receipts.
