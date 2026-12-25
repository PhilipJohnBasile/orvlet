# Orvlet Engine: LAN model sharing and port selection

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Decided 2026-09-26: other devices on the
user's local network may use the model the engine has loaded, **only when the user turns sharing
on**. It is off by default, never turns itself on, and ends when the user stops it, the engine
stops or Orvlet quits. The loopback API, its token and its checks are unchanged.

## What is shared

`/health` and Ollama `/api/embed` remain excluded from this allowlist and are known
Engine routes refused with 403 (see `engine-health-and-ollama-embeddings.md`).

- The model loaded in the engine, and the embedding encoder chosen in settings (which loads on its
  first request, as it does for this Mac). LAN clients never load, replace or unload a chat model,
  and never change settings.
- Routes, and nothing else: `GET /v1/models` (only the loaded chat model and the configured
  embedding encoder), `POST /v1/chat/completions`, `POST /v1/messages` and `POST /v1/embeddings`
  (trailing `/` allowed). Every other engine route (monitor, metrics, logs, decisions, audio, the
  Ollama routes, and all control and Model library operations, which exist only on Main's control
  channel) answers 403 "This route is not available over the network." Unknown paths are 404.
- A chat request naming a model that is not loaded is 404 ("… is not loaded in the Orvlet Engine
  on this Mac. Devices on the network cannot load models."); without a loaded model a request that
  names none is 400.

## Security

- **Separate key.** LAN clients authenticate with a LAN API key, `orvlet-lan-` followed by 64
  lowercase hexadecimal characters (256 random bits), sent as `Authorization: Bearer <key>` or
  `x-api-key`. It is not the engine's internal token, which never leaves this Mac. Main generates
  it the first time sharing is turned on and stores it sealed with the OS-backed credential
  encryption (Keychain key through Electron `safeStorage`) in `{home}/.orvlet/v2/engine-lan-sharing.json`,
  next to the plain settings (address, port, advertising choices). Without OS encryption sharing
  cannot be turned on (fail closed). **Regenerate key** replaces it; a running share switches to
  the new key at once and the old key stops working. The key reaches the renderer only when the
  user presses **Copy key**.
- **Bind to one LAN address, only while on.** The engine binds the one IPv4 address the user chose
  from this Mac's addresses: private ranges 10/8, 172.16/12, 192.168/16, link-local 169.254/16, or
  Tailscale 100.64/10. The wildcard `0.0.0.0`, loopback and public addresses are refused, and the
  address must exist on an up interface at start. Nothing listens on the network while sharing is
  off. IPv6 is not offered in this version.
- **Port auto-select.** The user picks a preferred port (default 47832, 1024–65535). The engine
  tries it, then the next nine (never above 65535), binds the first one that is free, and reports
  the chosen port; Settings shows "Using port N (P was in use)" when they differ. When all ten are
  taken it refuses with the range it tried. The listener sets `SO_REUSEADDR`, so a port whose
  earlier connections are still in TIME_WAIT (a share stopped and started again) is taken at once;
  because on macOS that option would also let it shadow another program listening on the wildcard
  address with the same port, a port that accepts a connection now is skipped first.
- **Checks for every connection**, in order: per-client limits (below) → 429 with `Retry-After`;
  a malformed request → 400; any `Origin` header → 403 (web pages never get ambient access); a
  missing or wrong key → 401 (counted as a failed attempt); a route outside the list above → 403;
  a body over 8 MiB → 413; chunked request bodies → 411. A reply to `HEAD` (always a refusal: no
  route is offered for it) carries the headers only, the 429 and 503 answered before authentication
  included. Choosing the port (which may probe it) happens without holding the gateway's lock. Accepted requests are forwarded to the
  engine's loopback API with the internal token and the header `X-Orvlet-Model-Load: never`, which
  makes the engine refuse to load or replace a model for that request (the header can only
  restrict, and the loopback API accepts it only with the token). The answer, streaming included,
  is relayed unchanged; a client that hangs up cancels its generation.
- **Per-client rate limits** (by source IP): at most 4 connections at a time, 120 requests per
  minute (bursts of 30), and after 10 failed keys within 10 minutes that address is refused for
  10 minutes. At most 16 LAN connections in total.
- **Request log.** The engine log (`specs/orvlet-engine.md`, "Engine log") records `lan.started`
  (address, port, preferred port, advertised services), `lan.request` (client IP, method, route,
  status, duration), `lan.refused` (client IP, status, a reason code) and `lan.stopped`. The key,
  headers and bodies are never logged. Forwarded requests also appear in the monitor's recent
  requests like any loopback request.
- **HTTPS is optional; HTTP stays available.** With **Use HTTPS** off (the default) traffic is
  plain HTTP: the key, prompts and answers cross the network unencrypted, and Settings says so next
  to the switch. With it on, the share is HTTPS only on its port (below). Either way: share only on
  a network you trust, or over Tailscale (which encrypts between devices).
- **macOS Local Network privacy.** Advertising with Bonjour may make macOS ask the user to allow
  Orvlet on the local network the first time sharing is turned on. That happens only after the
  user's action; nothing binds a LAN address or advertises at startup. Apple's rules (TN3179,
  "Understanding local network privacy", macOS 15 and later): listening for and accepting incoming
  TCP connections does not need the Local Network privilege; registering a Bonjour service and
  making an outgoing connection to a local network address do. The engine's port probe (an outgoing
  connection to the chosen address, "Port auto-select") is such a connection, so it may also raise
  the prompt; when the privilege is denied the probe simply fails and the port is bound as usual.
  With **Advertise with Bonjour** off, devices therefore reach the share whether or not Orvlet holds
  the privilege (Apple's documented rule; not yet observed with the packaged Orvlet app's identity).

## HTTPS (ledger row 604)

- **Certificate.** Main makes a self-signed certificate the first time HTTPS is used, with
  `/usr/bin/openssl` (the LibreSSL that ships with macOS) run with arguments only, no shell: a P-256
  key (`ecparam -name prime256v1 -param_enc named_curve -genkey`, then PKCS#8), a certificate
  `CN=Orvlet on <this Mac>` valid 397 days with `extendedKeyUsage=serverAuth` and subject
  alternative names for the share's address, this Mac's other local network addresses (its Tailscale
  addresses only when the share itself is on Tailscale), `<host>.local` and `localhost`, packed as PKCS#12 (3DES and a SHA-1 MAC, which macOS reads). The intermediate files
  live in a private 0700 temporary folder that is removed at once, even when a step fails; the
  passphrase reaches openssl as a file in that folder, never on a command line. Leftover temporary
  copies next to the certificate files (from an interrupted write) are removed before a new
  certificate is made. No network is used.
- **Storage.** `{home}/.orvlet/v2/engine-lan-tls.p12`, mode 0600 (folder 0700). Its random 256-bit
  passphrase is sealed with the OS-backed credential encryption in `engine-lan-sharing.json`, like
  the LAN key; without OS encryption HTTPS cannot be turned on (fail closed). The settings file also
  keeps the certificate's SHA-256 fingerprint, its addresses and its dates (public facts).
- **No Keychain.** The engine loads the file with `SecPKCS12Import` and `kSecImportToMemoryOnly`
  (macOS 15+): the identity lives in the engine's memory only, nothing is added to a keychain and
  there is no Keychain prompt. Checked on 2026-09-30 with a scratch probe: the import, an
  `NWListener` TLS handshake with a client pinned to the certificate and a request/response
  exchange succeeded without a prompt, and `security find-identity -v` and
  `security find-certificate -a -Z` listed the same items before and after.
- **Listener.** With HTTPS only the LAN listener changes: an `NWListener` with TLS (1.2 or later)
  bound to the chosen address and port (the same auto-select, the same skip of ports another program
  listens on). Before a handshake starts, the device's address is checked like any connection
  (lockout, per-device limits); at most 4 handshakes per address and 16 in all may be in progress,
  and a handshake not finished within 10 s is dropped. Each accepted TLS connection is bridged to a local socket pair and served by the same
  gateway code as HTTP (limits, key, routes, relay, log), so nothing about what is shared differs.
  A plain HTTP request to the HTTPS port fails its handshake and is closed.
- **Interface limit (observed 2026-10-14, ledger row 604).** The HTTPS listener answers devices whose
  traffic arrives on the interface that owns the share's address. A Linux VM on this Mac
  (192.168.64.2 behind the `bridge100` virtual network) reached an HTTP share on the Wi-Fi address
  192.168.1.50, but its TCP connection to an HTTPS share on that same address was never answered
  (with the installed engine and with a copy outside the app bundle); with the share on the
  bridge's own address 192.168.64.1 the same VM completed TLS 1.3 at once. A device on the same
  Wi-Fi or Ethernet network reaches the Wi-Fi or Ethernet address directly and is not affected; a
  VM, an Internet Sharing client or a routed subnet that reaches the address through a different
  interface of this Mac is, and should use HTTP or a share on the address of the interface it is
  on. Cause (probed 2026-10-14 with a scratch Swift program, not engine code): a plain-TCP
  `NWListener` whose `requiredLocalEndpoint` is 192.168.1.50 also never answered the VM (curl 28),
  while a port-only `NWListener` (any address) accepted the VM's connection with local endpoint
  192.168.1.50; so Network.framework scopes an address-bound listener to the interface that owns
  the address, and TLS plays no part. The HTTP share uses a BSD socket bound to the address, which
  has no such scoping. The engine keeps the address-bound listener: listening on every address and
  dropping connections to other addresses would expose the HTTPS port on interfaces the user did
  not choose. The limit is told to the user where it matters: the HTTPS note in Settings ends with
  "Devices must reach this Mac on the network that owns this address; a virtual machine or
  Internet Sharing client on this Mac should use the address of its own network.", and the
  second-device helper (`scripts/orvlet-engine-lan-https-peer-check.sh`), when it gets no TCP
  connection (curl 7 or 28), prints the same advice and says that a device on the same Wi-Fi or
  Ethernet network that still times out while an HTTP share on the same address answers is an
  Orvlet bug to report. When the model request fails, the helper reports only its own checks (no
  missing-file noise from reading an empty answer); its verdict and exit code are unchanged.
  Confirmed again 2026-10-14 for ledger row 476 (receipt row476, `https-scope-probe.log`): from a
  VM routed over `bridge100` to `192.168.1.50`, a plain bound BSD socket and an `NWListener` without
  a local endpoint accepted, while an `NWListener` with `requiredLocalEndpoint` `192.168.1.50` and a
  BSD socket with `IP_BOUND_IF` = `en0` timed out; on `192.168.64.1` (the bridge's own address) all
  accepted. The address-bound listener therefore behaves like an `IP_BOUND_IF` socket: a connection
  whose packets arrive on another interface of this Mac gets no answer at all, not a refusal. This
  explains the VM result; it is not an observation of HTTPS from a physical device on the Wi-Fi or
  Ethernet network, which remains unobserved.
- **Certificate addresses.** A share on an address the certificate does not name makes Main make a
  new certificate first (devices must trust the new fingerprint); so does a certificate within 30
  days of expiry. **Regenerate certificate** makes a new one at any time; a running HTTPS share
  restarts with it.
- **Trust on devices.** Settings shows the SHA-256 fingerprint and offers **Export certificate**
  (the public certificate as PEM; the key never leaves the `.p12`). Devices either install the
  certificate or pin its fingerprint; many OpenAI-compatible apps can do neither, which is why HTTP
  stays available. Bonjour TXT carries `scheme=https`.
- The certificate and passphrase are never logged; the engine redacts the passphrase.

## Bonjour

While sharing is on and **Advertise with Bonjour** is checked (default on), the engine registers
`_orvlet._tcp` (name "Orvlet on <this Mac's name>", on the chosen address's interface only) with
TXT records `path=/v1`, `api=openai`, `auth=key`, `version=<engine version>` and `scheme=http` or
`scheme=https`, and, when **Also
advertise as an OpenAI-compatible server** is checked (default off), the same as `_openai._tcp`. The
registrations are removed when sharing stops or the engine exits. Nothing is advertised while
sharing is off. The advertiser is an interface (`ServiceAdvertising`), with a DNS-SD implementation
in the engine and a recording double in tests.

**Registration results (ledger row 559).** A DNS-SD registration can be accepted at once and fail
later: macOS answers `kDNSServiceErr_PolicyDenied` (-65570) through the registration's callback
while Orvlet is not allowed on the local network (the user denied the Local Network prompt, or has
not answered it yet), and other DNS-SD errors arrive the same way. The engine follows each
registration's latest result. A type whose latest result is an error is left out of `advertised`
and listed in the status's `advertiseErrors: [{type, code}]`, and the engine logs
`lan.advertise_failed` with the type, the code and, for -65570, `reason: local_network_denied`
(also for a registration refused at once, which is never listed in `advertised`). When macOS later
allows it, the same registration succeeds, the type returns to `advertised` and the error is
cleared. Withdrawing the registrations clears both. While sharing, Settings shows under the
switch, for -65570: "macOS has not allowed Orvlet on the local network, so other devices cannot
find this share with Bonjour. Allow Orvlet in System Settings → Privacy & Security → Local
Network. Devices that know the address and port can still connect." and for any other code:
"Bonjour could not advertise this share (DNS-SD error N). Devices that know the address and port
can still connect." Accepting incoming connections needs no Local Network permission, which is why
the address and port keep working.

## Control and settings

- Control channel (Main → engine): `lanSharingStart {lan: {address, port, key, advertise,
  advertiseOpenAI, serviceName, tls?: {p12Path, passphrase}}}` (replaces a running share),
  `lanSharingStop`, `lanSharingStatus`. Each answers the sharing status: `{enabled, address?, port?,
  preferredPort?, scheme?: "http" | "https", advertised: [service types], advertiseErrors?: [{type,
  code}], startedAt?, clients:
  [{address, firstSeen, lastSeen, requests, refused, active, limitedUntil?}]}`. `lanSharingStatus`
  never starts the engine.
- Main (`packages/desktop/src/main/orvletEngineLanSharing.ts`) owns the settings file, the key and
  the address check (the address must be one this Mac has now, classified like remote control's
  addresses). Turning sharing on starts the engine when needed. Sharing is not restored after the
  engine exits or Orvlet restarts: the switch shows off and the user turns it on again.
- Settings → Model library → **Engine** has a **Share on the local network** card: the switch (off
  by default) with the warning above, the address and preferred port, the two advertising choices,
  **Use HTTPS** with the certificate's fingerprint and dates, **Export certificate** and
  **Regenerate certificate**, and, while on: the address and port devices use
  (`http://` or `https://<address>:<port>/v1`), **Copy key**,
  **Regenerate key**, the clients seen during this share (address, last seen, requests, refused,
  active connections, rate-limited) and **Stop sharing**. The card reads the status when the tab
  is shown, and every 2 s only while sharing is on, the tab is shown and the window is visible;
  reading it never starts the engine. The address, port and advertising choices can be changed
  while sharing is off.

## Tunnel boundary

LAN sharing is a listener on one current private or Tailscale interface address. Orvlet does not
create or sign in to a Cloudflare account, install or start `cloudflared`, create a public hostname,
or claim that a user-managed tunnel has the same reachability or security properties as the direct
LAN listener. A tunnel is a separate, explicit user-managed network integration; no product tunnel
or hosted relay is implied by this feature. Public addresses remain refused by the LAN listener.

## Port selection elsewhere

The loopback API has no user-configured port: the engine binds port 0 and the kernel chooses
(`specs/orvlet-engine.md`, "Lifecycle"). The only user-configured engine port is the LAN sharing
port above, which is where auto-select applies.

## Verification

- The native suite defaults to loopback-only fixtures and never advertises on a real network. The
  opt-in `servesAnExplicitNonLoopbackInterface` test requires
  `ORVLET_ENGINE_LAN_TEST_ADDRESS` to name one current private or Tailscale IPv4 address of this
  Mac. It binds only that address, disables Bonjour, uses a synthetic responder and temporary key,
  and sends requests to that same address from the test process. This verifies the production bind
  and gateway path on a non-loopback interface; it does not prove that a second device can reach the
  port and must not be reported as second-device acceptance. Do not set this variable on an
  untrusted network.

- `swift test` (`LANSharingTests.swift`), by default with the gateway bound to `127.0.0.1` through a
  test-only initializer flag (the control channel cannot select loopback) and a recording
  advertiser, so the default tests never bind a LAN address or advertise on a real network: a
  request without the key or with a wrong key is 401; management and monitor routes are 403 even
  with the key; `Origin` is 403; a chat request with the key reaches the engine and streams back; a
  request naming an unloaded model is 404 and never loads; `/v1/models` lists only the loaded
  model; the per-client
  limit and the failed-key lockout answer 429; the client list and the `lan.request` log entry name
  the client address; Bonjour registrations exist only between start and stop (and never with
  advertising off); the address check refuses loopback, wildcard and public addresses without the
  test flag; port auto-select skips a taken port and refuses when the whole range is taken.
- `tests/orvlet-engine-lan-sharing.test.ts`: the settings store (sealed key, fail closed without
  encryption, key format), address validation, the control parameters Main sends, and the Host ↔
  Main schemas. HTTPS: the certificate made with the real `/usr/bin/openssl` in a temporary home
  (0600 file, 0700 folder, sealed passphrase, fail closed without encryption, the fingerprint stable
  across reads and new on regenerate, a new certificate for an address it does not name, the PEM
  export without a private key, `tls` in the start parameters only with HTTPS on).
- `LANSharingTests.swift` (HTTPS): a certificate made with `/usr/bin/openssl` in a temporary
  folder; the gateway on 127.0.0.1 with it answers `/v1/models` over TLS to a client pinned to the
  certificate, refuses a plain HTTP request on the same port, advertises `scheme=https`, and
  refuses a world-readable `.p12` or a wrong passphrase.
- `TypedDecisionModelTests.swift` (with `ORVLET_ENGINE_TEST_MODEL_HOME`): a streamed chat with the
  real Qwen3-0.6B through the gateway on 127.0.0.1, and `/v1/decisions` refused (403) there.
- Observed on 2026-09-26: the Swift tests above passed (`swift test`, 104 tests in the engine
  suite); the real debug engine binary refused `lanSharingStart` for `127.0.0.1`, `0.0.0.0` and
  `8.8.8.8` over the control channel and reported sharing off. The TypeScript tests passed.
- `tests/orvlet-engine-lan-sharing-real-interface.test.ts` (opt-in: `ORVLET_ENGINE_TEST_BINARY`,
  `ORVLET_ENGINE_TEST_MODEL_HOME`, `ORVLET_ENGINE_LAN_TEST_ADDRESS`): Main's LAN sharing code and
  supervisor drive the real engine with a real local model (Qwen3-0.6B, never downloaded); another
  listener takes the preferred port on the given address first, so the share must auto-select the
  next one, and Settings' note reads "Using port N (P was in use)." Requests sent to that address
  from the test process: no key 401, `/health` 403, an `Origin` 403, `/v1/models` lists the loaded
  model, a real chat answer, an unloaded model 404 (never loaded), Orvlet's provider discovery with
  the address and key lists the model, the client list names the address, loopback on that port is
  refused (bound to the chosen address only), and after **Stop sharing** nothing listens. Bonjour is
  off. Observed 2026-10-06 with the installed 2026.10.5.1 engine
  (`/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine`, built from main
  `19cd9b2ae`) on this Mac's `192.168.1.50`: 1 passed (three runs). Same-host evidence only, as
  above.
- `tests/orvlet-engine-lan-sharing-https-peer.test.ts` (opt-in: the three variables above plus
  `ORVLET_ENGINE_LAN_PEER_SHELL`, a command split on spaces and run without a local shell, which
  runs the POSIX `sh` script it receives on standard input on another machine, for example
  `ssh user@other-mac.local sh -s` for a second device or `colima ssh -p <profile> -- sh -s` for a
  Linux VM): Main's sharing code makes the
  certificate with the real `/usr/bin/openssl`, the real engine with a real local model shares over
  HTTPS on the given address with Bonjour off, and the other machine's own `curl` (and `openssl`,
  when present) talks to it. The exported PEM and the LAN key travel to the peer only on that
  command's standard input, never on a command line, into a 0700 temporary folder the script
  removes. Over HTTPS from the peer: the certificate verifies against the exported PEM by the
  share's IP address and its public key matches a SHA-256 pin; without the PEM, with a wrong pin, or
  as plain HTTP the request fails; no key is 401; `/v1/models` lists the loaded model; a streamed
  chat completes with text; the client list names the peer's own source address, which must not be
  one of this Mac's addresses. After **Regenerate certificate** the peer's old PEM fails and the new
  one succeeds; after **Stop sharing** the peer's connection is refused. With
  `ORVLET_ENGINE_LAN_PEER_EVIDENCE=<file>` the test writes a JSON summary with no key and no PEM.
  A peer that is a VM on this Mac proves a separate operating system, TLS stack and source address,
  not the owner's physical network (Wi-Fi client isolation, router, the other device's trust
  store); only a peer on another physical device clears the real-device gate. Because of the
  interface limit above, a VM peer needs the share on the VM network's own address (for colima
  with `--network-address`, the `bridge100` address such as 192.168.64.1).
  Observed 2026-10-14 with the installed engine
  (`/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine`, 2026.10.11 build,
  which contains every LAN sharing change), the real Qwen3-0.6B-4bit, the share on 192.168.64.1
  and a colima Ubuntu VM (Linux 6.8, curl 8.5.0, OpenSSL 3.0.13, source address 192.168.64.2) as
  the peer: 1 passed in 15 s. TLS 1.3 verified against the exported PEM, pin matched, 401 without
  the key, curl 60 without the PEM, 90 with a wrong pin, 52 for plain HTTP, the streamed chat
  answered `ORVLET_LAN_PEER_ACCEPTED`, the second-device helper passed unchanged, the client list
  named 192.168.64.2, the old PEM failed (60) after Regenerate and the share refused (7) after
  Stop. Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row604/`. Not
  run: a peer on another physical device on the owner's network, the Local Network prompt for
  Orvlet.app, and the Settings card driving the share in the running app.
- `tests/orvlet-engine-lan-https-peer-check-helper.test.ts` (always runs; loopback only): the
  second-device helper, with the tools on PATH and with stock macOS tools when present, against a
  test-fixture HTTPS server imitating the share's routes (every check passes, exit 0, the key is
  never printed), against a closed port (exit 1, the Local Network and interface-limit advice, no
  missing-file noise) and with refused inputs (a PEM with a private key, an `http://` address,
  credentials in the address, a malformed or empty key, a missing certificate). The fixture is not
  the engine and is no evidence about HTTPS sharing itself. `packages/ui/test/engineLanSharingCard.test.tsx`
  checks that the interface-limit sentence appears in the HTTPS note and not in the HTTP warning.
- `LANSharingTests.swift` (registration results, row 559): with the recording advertiser, a
  registration that later reports -65570 leaves `advertised`, appears in `advertiseErrors` and logs
  `lan.advertise_failed` with `local_network_denied`; a later success restores it; stopping clears
  both. `DNSServiceAdvertiser` itself registers a uniquely named `_orvlet._tcp` on the local-only
  interface (`kDNSServiceInterfaceIndexLocalOnly`, never sent on a network) and reports its
  callback's result.
- `tests/fixtures/engine-lan-bonjour-peer-real-app.row559.mjs` (opt-in Electron acceptance, row
  559): the real desktop app in a disposable home, with a real engine and a real local MLX model
  cloned into that home, is driven through its UI: Model library → Library → **Load**, then Engine →
  **Share on the local network** with the address `ORVLET_ENGINE_LAN_TEST_ADDRESS` chosen in the
  card, **Advertise with Bonjour** on, and the switch turned on; **Copy key** is pressed and the key
  is taken from the page's clipboard call (the system pasteboard is not written). Another machine
  reached through `ORVLET_ENGINE_LAN_PEER_SHELL` (a command split on spaces, run without a local
  shell, that runs the POSIX `sh` script it receives on standard input there, e.g.
  `colima ssh -p <profile> -- sh -s` or `ssh user@other-mac.local sh -s`) receives only the key, on
  standard input. It must find the share with its own Bonjour client (`avahi-browse`, or `dns-sd`
  on a Mac), resolve the address, port and TXT from mDNS alone, and then: no key 401, `/v1/models`
  with the key lists the loaded model, a chat completion with the key answers. The card's client
  list must then name the peer's address, which must not be one of this Mac's addresses. After
  **Stop sharing** the peer's Bonjour browse no longer finds the share and its request fails.
  Before the switch is turned on the fixture checks that the engine's macOS "responsible process"
  is the one that launched the fixture (so the run cannot raise a Local Network prompt for a new
  app identity), and stops otherwise. A peer that is a VM on this Mac proves a separate operating
  system, mDNS stack and source address over a real (virtual) broadcast network; it does not prove
  the owner's Wi-Fi or Ethernet network, a physical device, or the Local Network prompt of the
  signed Orvlet app, which remain the owner's step. The peer command runs with the environment that
  launched the fixture (the app and the fixture's own code use the disposable home), so `colima` and
  `ssh` find the user's own profile and keys. With `ORVLET_ROW559_OWNER_SCRIPT` set to
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row559/peer-check.sh` the
  fixture also runs the owner's standalone peer script on the peer against the same share (and,
  with `ORVLET_ROW559_OWNER_SCRIPT_LOCAL=1`, its `dns-sd` branch on this Mac as a parser check
  only). Every `lan.request` and `lan.refused` in the engine log must be attributed: to the peer's
  source address, or, only when that same-host parser check ran, to one of this Mac's own addresses
  (the check deliberately makes one request without the key, so its `lan.refused` is expected and
  is reported apart as "same-host parser check, not peer evidence"). Any other client, or a
  same-host client when the check did not run, fails the run. The card's row for the peer must
  show exactly the peer's attributed counts (requests including refused, and refused). If
  `ORVLET_FIXTURE_OUTPUT` already holds files, the fixture never overwrites them: it writes into a
  new subfolder `run-<UTC time>-<pid>` there and prints the folder it used, so a queued run
  cannot fail on an earlier receipt (helpers in `tests/fixtures/engine-lan-bonjour-peer-row559-lib.mjs`,
  unit-tested by `tests/engine-lan-bonjour-peer-row559-fixture.test.ts`).
  Recorded 2026-10-14 (row 559 receipt): passed with a colima Linux VM peer on the vzNAT
  bridge (`192.168.64.1` shared, peer `192.168.64.4`, `avahi-browse`), Qwen3-0.6B-4bit loaded in
  the Library.
- `tests/orvlet-engine-lan-sharing-peer-host.row666.test.ts` (opt-in: the three variables above,
  `ORVLET_LAN_PEER_DOCKER_IMAGE` naming a glibc image already present, and `DOCKER_HOST` naming a
  Docker daemon on a separate host that has its own network address and a route to the share's
  address that does not pass through a process on this Mac; for example a Colima VM started with
  `--network-address`, with a host route to the share's address through its `col0` interface):
  ledger row 666, "use another device's models", from a separate host. The share is started as in
  the test above (Main's code, the real engine, a real local model, Bonjour off). A disposable
  container on the peer host then (1) runs `scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs`
  in a pseudo-terminal, answering its prompts (base URL, the typed HTTP acknowledgement, the hidden
  key), so the documented second-device helper lists the shared model and streams a chat answer,
  and its own "this address belongs to this Mac" guard passes; (2) runs this branch's remote Orvlet
  server (the Docker remote-workspace path) with an **Other local OpenAI-compatible server**
  provider whose base URL is the share and whose key comes from an API key helper command reading a
  0600 file in the container (`specs/cloud-provider-credentials.md`), so Orvlet's own **Fetch
  models** on that host lists the shared model and an agent task there gets an answer from it.
  The engine's client list must name the peer's address, which must not be any of this Mac's
  addresses (the test fails otherwise, so a Docker setup that relays through this Mac cannot pass),
  with the refused no-key request counted; no request may come from this Mac's own addresses.
  After **Stop sharing** the peer can no longer connect. The key reaches the container only on
  standard input; it is never on a command line. This is cross-host evidence over a virtual
  network on this Mac, not a physically separate device on the Wi-Fi or Ethernet LAN: it does not
  clear the physical-device gate, Bonjour discovery from another device, or Orvlet's desktop app
  on a second Mac. Observed 2026-10-14 with the installed engine
  (`/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine`), Qwen3-0.6B-4bit, the
  share on this Mac's `192.168.1.50`, and a Colima VM (`vz`, `192.168.64.5` on `bridge100`, Linux
  6.8, `debian:bookworm-slim` container) as the peer: 1 passed (two runs). The engine saw only
  `192.168.64.5`; its LAN log shows the helper's and Orvlet's `/v1/models` and
  `/v1/chat/completions` requests answered 200, the no-key request refused 401, and Orvlet's model
  discovery probing two routes outside the allowlist (403) and one unknown path (404). Evidence:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row666/`.
- `tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts` (ledger row 476; opt-in: the three
  variables above plus `ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT`, a Docker context whose daemon runs
  in a VM with its own address on a network this Mac is on, for example a colima profile started
  with `--network-address`, and optionally `ORVLET_ENGINE_LAN_PEER_IMAGE`, a Node image already
  present in that VM, default `node:22-bookworm-slim`; the test never pulls an image; and
  `ORVLET_ENGINE_LAN_PEER_SCHEMES`, default `http,https`): before sharing, the test reads the VM's
  route table (`/proc/net/route`) and addresses and classifies its path to the address
  (`tests/fixtures/lan-peer-vm-path.ts`): *direct* when the address is on a link of the VM (the vmnet
  bridge's `192.168.64.1`), *routed* when the VM sends to one of this Mac's addresses on its link,
  which delivers locally (the en0 address), or *needs a route* when the VM would go through a gateway
  that is not this Mac. colima's default route to the en0 address is lima's user-mode NAT
  (`192.168.5.2`), which relays the connection from this Mac itself; the share would see this Mac as
  its client, which the test rejects on purpose. The test then adds a host route in the VM only,
  `ip route replace <address>/32 via <this Mac's address on the VM's link> dev <that link>`, through
  a privileged container that enters the VM's namespaces (`nsenter -t 1 -m -n`, image already
  present), checks the path is now routed, and deletes the route afterwards. Main's sharing code
  shares the real engine's loaded model on the given address with Bonjour off, over HTTP and then
  over HTTPS. On a routed path the HTTPS listener is interface-scoped (see "HTTPS", "Interface
  limit"), so instead of the helper the test checks that this Mac connects to the HTTPS port and the
  VM's connection times out. That check is recorded as an explanation (`"result": "explanation"`
  with a fixed `meaning` saying it is not evidence that HTTPS works from a physical device on the
  network that owns the address), never as a pass. The unchanged second-device helper
  `scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs` runs inside a container on the VM's host
  network under a pseudo-terminal, and the test answers its prompts the way the owner would: the
  base URL, `SEND KEY OVER HTTP` for HTTP, or for HTTPS the exported PEM, after checking that the
  fingerprint it prints equals the one Settings shows, then `MATCH`; the LAN key at the hidden
  prompt only (never on a command line); and the loaded model. The helper must print "Peer
  acceptance passed" and exit 0 both times. From the same VM: no key and a wrong key are 401, an
  `Origin` is 403, `/health` is 403, an unloaded model is 404, plain HTTP to the HTTPS port fails.
  The client list must name the VM's own address, which must not be one of this Mac's addresses (a
  peer whose traffic a proxy on this Mac relays fails). After **Stop sharing** this Mac refuses a
  connection to the address and port, and the VM's connection is refused; on a virtual path that
  drops connections to closed ports instead (a VM reaching the en0 address routed over the vmnet
  bridge), the VM's timeout counts only when a port this Mac shows closed on the same address times
  out from the VM in the same way. With `ORVLET_ENGINE_LAN_PEER_EVIDENCE=<file>` the test writes a JSON summary with no key,
  labelled `"peer": "VM on the same Mac"`; evidence from this test is always worded that way and never
  as a second device on the LAN. `tests/orvlet-engine-lan-peer-vm-path.test.ts` covers the path
  classification with the route tables a colima VM printed, and the explanation wording of the routed HTTPS entry.
  `tests/orvlet-engine-lan-sharing-spec-entries.test.ts` (always runs) checks that this spec keeps
  every row's opt-in LAN test entry (rows 604, 666 and 476), one "Interface limit" paragraph whose
  quoted Settings sentence is the one the card ships, and the "VM on the same Mac" wording.
  A VM is a separate host with its own kernel, network stack, Node and address, reaching the share
  over a virtual network; it is not the owner's physical Wi-Fi or Ethernet (router, client
  isolation) and does not run the packaged Orvlet app, so it does not clear a gate that names a
  physical second device or the packaged app's Local Network prompt.
- `tests/fixtures/engine-lan-sharing-real-app.row476.mjs` (ledger row 476; opt-in:
  `ORVLET_ACCEPTANCE_MODEL_DIR`, an MLX model folder cloned into the disposable home,
  `ORVLET_FIXTURE_OUTPUT`, `ORVLET_ENGINE_LAN_TEST_ADDRESS` and
  `ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT`): the desktop app from the checkout in Electron (isolated
  home and profile, mock keychain, the release engine in `packages/desktop/resources/orvlet-engine`)
  loads the model in Settings → Model library, chooses the address in the LAN sharing card, turns
  **Advertise with Bonjour** off and **Share on the local network** on, and presses **Copy key** (the
  renderer's clipboard write is captured in the page, so the system clipboard is untouched; the key
  is never on screen or on disk). Before the switch it checks that macOS holds the same app
  responsible for Electron, the engine and the fixture, so the port probe cannot make macOS ask on
  behalf of a new identity; otherwise it stops. The VM peer then runs the unchanged helper against
  the URL the card shows (with the same host route as above), the card's device list must name the
  VM and not this Mac, and after **Stop sharing** nothing listens. Observed 2026-10-14 (receipt
  row476, run 8): passed on `192.168.1.50`. It is still a VM on the same Mac and the app launched
  from a terminal session, not the packaged app opened from Finder: it does not show the packaged
  app's own Local Network prompt behaviour.
- Not verified by the ordinary loopback suite: sharing on a real LAN address, a real device on a
  real network, the macOS Local Network prompt, Bonjour discovery from another device (tests never
  advertise on a real network), and the Settings card in the running desktop app (its pure helpers
  are unit-tested; the opt-in fixture above renders it in Electron). An opt-in same-host interface test, when run,
  is weaker evidence than a second-device request and does not clear that gate.

## Network peer and second-device check (ledger row 534)

This section is kept apart from the bullets above so it does not overlap other rows' edits.

- **Local Network permission on each side.** Besides the rule above: Orvlet on the *connecting* Mac
  needs the permission there, because an outgoing connection to a local network address is a local
  network operation for the app that makes it (a helper's operations count as its parent app's).
  Command-line tools run from Terminal or over SSH are exempt, which is why `curl` on another
  computer never asks. Whether macOS counts the sharing side's port probe, a connection to the Mac's
  own address, as a local network operation is not verified; if the user denies the permission the
  probe fails, the port is treated as free and sharing still binds and serves.
- `tests/orvlet-engine-lan-sharing-network-peer.test.ts` (opt-in: `ORVLET_ENGINE_TEST_BINARY`,
  `ORVLET_ENGINE_TEST_MODEL_HOME`, `ORVLET_ENGINE_LAN_TEST_ADDRESS` and
  `ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT`, a Docker context whose daemon runs in a separate VM with
  its own address and a route to the share's address that does not pass through a process on this
  Mac, e.g. a colima profile started with `--network-address` plus a VM route to that address
  through its `col0` interface; the `node` and `curl` images must already be present, the test
  never pulls). The share is started as in the real-interface test (shared fixture
  `tests/fixtures/orvlet-engine-lan-share-session.ts`: Main's code, the real engine, a real local
  model, Bonjour off). Containers on the peer then run the owner's steps: `curl` without the key
  (401), `curl /v1/models` (lists the loaded model), one `curl` chat completion (an answer), and the
  unchanged `scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs` at a real TTY driven by
  `/usr/bin/expect` ("Peer acceptance passed", exit 0). Every client-list entry must be an address
  that is not this Mac's, with at least five requests and one refusal. The key reaches the
  containers only through the environment and is never written to the optional JSON receipt
  (`ORVLET_ENGINE_LAN_PEER_RECEIPT`).
- **After Stop sharing** (`tests/fixtures/orvlet-engine-lan-after-stop-probe.ts`, decision in
  `assessPeerAfterStop`, unit-tested without the opt-in variables): a connection from this Mac to the
  share's address and port is refused; the test then binds its own probe listener on that exact
  address and port, which fails while anything still holds it, and the peer's request to the
  share's URL must be answered by the probe with a per-run marker, from the same peer address the
  engine's client list named. That shows positively, from the peer, that the path to the address and
  port is live and the engine no longer answers there. With the probe closed, the peer gets no
  answer: `curl` exit 7 (refused), or 28 only when a never-used port on the same address (also
  refused on this Mac) gives 28 too, because a VM routed to the Mac's en0 address through vmnet gets
  no reset for any closed port. A timeout matching that baseline is not accepted without the probe.
  With `ORVLET_ENGINE_LAN_PEER_EXPECT_REFUSAL=1` the timeout is not accepted at all: the peer must
  see the connection refused (exit 7). A VM peer sees that when the share uses the address of the
  VM's own virtual network on this Mac (e.g. `bridge100`, `192.168.64.1`), where macOS answers a
  closed port with a reset; this is a real refusal seen by a separate host, still on a virtual
  network, not a physical LAN.
- A VM on a host-only virtual network is a separate host, not a physical second device on the
  Wi-Fi/Ethernet LAN: it does not clear the second-device gate, Bonjour discovery, or Orvlet's app
  on a second Mac.
- `tests/fixtures/orvlet-engine-lan-second-device-check.ts` (owner-present, run on the sharing Mac;
  decision in `tests/fixtures/orvlet-engine-lan-second-device-assess.ts`, unit-tested without a
  model in `tests/orvlet-engine-lan-second-device-assess.test.ts`): starts the same share, prints
  the base URL, a key valid only for that run and the two `curl` commands for the other device. It
  reads the engine's own request log (`lan.request` entries, which name the client address, method,
  route and status; never the key or bodies) and waits until one address that is not this Mac's
  has both `GET /v1/models` answered 200 **and** `POST /v1/chat/completions` answered 200. Request
  counts alone never qualify a peer, and refused requests never count. It then stops sharing,
  checks that this Mac's connection to the address and port is refused, binds the after-Stop probe
  on that address and port and asks the user to run the models `curl` once more on the other
  device: the probe must see that same peer address (so the peer's path to the port is live and the
  engine no longer answers there). Finally it writes a JSON receipt without the key.
- **Result and exit status.** `PASS` (exit 0) only when all of these hold: a qualifying peer;
  that peer is on the serving address's subnet (`onServingSubnet: true`, by the serving
  interface's netmask); the serving interface is a Wi-Fi or Ethernet interface (`en<N>`), not a
  virtual bridge, VPN or tunnel (`bridge*`, `utun*`, `vmenet*` and the like); sharing stopped,
  nothing listens, and the probe saw the peer. `PASS_NOT_SAME_LAN` (exit 3) when everything else
  passed but the peer is off the serving subnet (a VM reaching the Mac's Wi-Fi address, a routed
  or VPN peer) or the share used a virtual interface (a VM on its own bridge): a working remote
  peer, but not same-LAN evidence. `INCOMPLETE` (exit 1) when another address made requests but
  not both a 200 models and a 200 chat completion; `NO_PEER` (exit 1) when no other address was
  accepted; `FAIL_AFTER_STOP` (exit 1) when sharing did not stop, something still listens, or the
  probe did not see the peer; `INTERRUPTED` (exit 130) on Ctrl-C. The receipt lists every reason.
  A bridged VM on the Wi-Fi/Ethernet subnet would look like a same-LAN device; the owner's
  instructions therefore require a separate physical computer, and the receipt cannot prove it.

## Passkey gating (ledger row 1515)

The relying-party and gate-decision module for requiring a WebAuthn passkey on
this shared surface is specified in `specs/passkey-shared-access-row1515.md`.
It is off by default, and the LAN key above remains the credential the engine
gateway enforces; that gateway does not yet demand a passkey session.

## Several named LAN keys (ledger row 2369)

`lanSharingStart` accepts `extraKeys`: up to 8 `{ name, key }` pairs besides the main `key`. Each key uses the same `orvlet-lan-` + 64 lowercase hex format, names are 1 to 40 characters on one line, and names and keys are unique (the main key is named `primary`). A request authenticates with any one of them; every key is compared in constant time. Removing a pair from the list and restarting the share (or sending the new set) revokes only that key. Each LAN request log line carries `keyName`; every key value is registered with the log redactor and is never written.

Main keeps the named keys beside the primary key in `{home}/.orvlet/v2/engine-lan-sharing.json` as `namedKeys: [{ name, prefix, sealedKey, scopes }]`, each sealed with the OS credential encryption exactly like `sealedKey`; a record that cannot be decrypted (or whose prefix does not match the recovered key) fails the start closed. `lanSharingAddNamedKey` makes one (256 random bits, sealed and read back before it is handed out; its text appears only in that answer) and `lanSharingRevokeNamedKey` removes one; both rewrite the file and, while a share runs, send the new `extraKeys` set with `lanSharingStart`, so the revoked key stops working at once and the others keep working. Settings → Model library → Engine → Share on the local network lists each named key by name, prefix and scopes, adds one with a name and at least one scope, and revokes one on its own; no view carries a key or its hash. The engine enforces the scopes as described below, and the log names the key.

### Scopes on named LAN keys (ledger row 2369)

An `extraKeys` entry may carry `scopes`, a non-empty set of `inference` (chat, messages and embeddings) and `models:read` (`GET /v1/models`); other scope names, duplicates and an empty list are refused at start. A request made with a scoped key reaches only the routes those scopes allow (the same route-to-scope table as the loopback key gateway); any other route answers 403 `scope` naming the key and the missing scope. The primary key and a key without `scopes` keep reaching every LAN route. Verification: `LANSharingTests.scopedLANKeysAreLimitedToTheirScopes` and `scopeValidation` (23 tests pass, real HTTP through the gateway), and `tests/orvlet-engine-lan-named-keys.row2369.test.ts` for Main's store, the `extraKeys` it sends and the view; the real two-client run is recorded in the row 2369 receipt.
