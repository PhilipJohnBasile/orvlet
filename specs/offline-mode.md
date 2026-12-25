# Work offline and the outbound connection audit log

## Goal

One switch that keeps Orvlet off the network while the user works with local models (Atomic Chat's
air-gapped privacy enclave, GPT4All's air-gap enforcer), and a local log of the connections Orvlet
made or refused. Nothing here is sent anywhere.

## The switch

- `offlineMode` in the desktop settings file (`~/.orvlet/v2/setting.json`, or under
  `ORVLET_DESKTOP_HOME_DIR`). Two places change it: **Settings → Privacy & network → Work offline**
  and the app menu item **Work Offline** (a check mark). There is no other owner: every process
  reads the file.
- Every Orvlet Node process installs the guard at start (`packages/shared/src/node/offline-guard.ts`):
  Main (`processLabel` `main`), each window's Local Host (`host`) and every agent and plain CLI
  process (`agent`, in `apps/orvlet-cli/packages/cli/src/main.ts` before anything else runs). The
  guard reads the file once before the process connects anywhere (Main passes its state to the Host
  in `ORVLET_OFFLINE_MODE` until the Host's own read), watches the settings folder and follows a
  change within moments, without a restart.
- A change is applied, never retried: a refused request fails with `EOFFLINE` ("Orvlet is working
  offline, so connections outside this Mac are blocked. Turn off Work offline to connect."), and no
  component retries it later.
- A saved on value is valid at cold start. The network guard adopts it before connecting;
  Main refreshes native menus only after Electron is ready. The existing ready bootstrap
  reads the current setting for its first menu; no early session access or extra queue is needed.

## What is refused while the switch is on

Only loopback stays reachable: `localhost`, `*.localhost`, `127.0.0.0/8`, `::1` and the unspecified
address. Local models (the Orvlet Engine, Ollama or LM Studio on this Mac) keep working.

| Path | Enforcement |
| --- | --- |
| Node network in Main, the Host and agents (fetch, http/https, TLS, WebSockets, MCP HTTP/SSE, WebFetch, WebSearch backends, provider requests) | `net.Socket#connect` refuses any destination that is not loopback before a packet is sent, and checks the answers of a connection's own `lookup` function (a loopback name answered with an outside address is refused); `dns.lookup` refuses names (IP literals need no query); `dns.lookupService` (reverse lookup) refuses non-loopback addresses; every c-ares query (`dns.resolve*`, `dns.reverse`, `dns.Resolver` and `dns.promises.Resolver`) is refused, because it asks a DNS server directly; UDP `connect` and `send` refuse non-loopback peers, including a send without an address on a socket connected earlier. |
| Chromium network of the app windows and the built-in browser (default session and every browser partition) | `webRequest.onBeforeRequest` cancels http(s)/ws(s)/ftp requests to non-loopback hosts (`installOfflineRequestFilter`). The artifact session keeps its own filter, which already blocks the network. |
| Child processes of Main, the Host and agents (git, gh, ssh, MCP stdio servers, formatters, hooks, language servers, unsandboxed commands) | On macOS they start under a Seatbelt profile that allows everything except outbound IP traffic leaving the Mac and DNS resolution (`buildOfflineSeatbeltProfile`). Name resolution is refused by denying the system resolver's Unix socket `/private/var/run/mDNSResponder` (on macOS 27 `getaddrinfo` reaches mDNSResponder through that socket, not through the `com.apple.dnssd.service`/`com.apple.mDNSResponder` Mach services, which stay denied too); that rule comes before the loopback allow, because Seatbelt applies the last matching rule and a later network-outbound deny also broke loopback connections. `localhost` still resolves locally and loopback stays reachable. On Linux they start under bubblewrap in a new network namespace (`--dev-bind / / --unshare-net`, `offlineChildWrapper`), which has no network at all: not even the host's loopback, so a child cannot reach a local model server. Without bubblewrap (`/usr/bin/bwrap`, `/usr/local/bin/bwrap`, `/bin/bwrap`) a child is not started while offline and the refusal is recorded as `spawn:<program>`. An agent the Host starts is not wrapped (it guards itself and its command sandbox cannot run nested): right before that spawn the Host registers its exact file and arguments (`exemptSpawnFromOfflineWrap`), and the guard exempts that one spawn once. Nothing a child presents exempts it: no environment variable or token is involved (a token in the environment would be readable by other processes of the user from the kernel's copy of the start-up environment, `KERN_PROCARGS2`). The old marker variable `ORVLET_OFFLINE_SELF_GUARDED` is removed from every child's environment and from the guarded process's own, so the agent's own children (MCP stdio servers, git, language servers, REPLs, unsandboxed commands) are wrapped. |
| Commands the agent runs (Bash, agent terminals, hooks) | Unsandboxed: the offline profile, also for node-pty terminals. In the command sandbox: network is forced off (no allowlist proxy), whatever the policy says. If the system cannot enforce either, the command is not run. MCP stdio servers with a sandbox get network off. |
| Orvlet Engine | Main refuses model search, model details, starting or resuming downloads and LAN sharing; turning the switch on pauses running downloads and stops LAN sharing. The Engine's loopback API keeps serving local models. |
| Model requests of the agent | A request to a provider outside this Mac is refused by the Node guard like any other connection. The agent's model failure classifier recognizes the refusal (`EOFFLINE` anywhere in the error's cause chain) as a network failure with the offline message that is not retryable, so the adapter does not retry it within the normal retry budget (the AI SDK marks every failed fetch retryable, so without this rule a non-streaming request's refusal was classified as a retryable server error) and it never triggers a model fallback. The agent's model catalog (`createModelCatalogPort`) follows the switch live: while it is on, every model whose provider base URL the guard would refuse (`isLocalOnlyUrl` is false) — as well as `apple-private-cloud-compute`, which sends prompts off-device through Apple's Private Cloud Compute service even though its bridge listens on loopback — carries the unavailable reason "Work offline is on, so models outside this Mac are not used.", so model fallbacks skip it with a `model.fallback.skipped` log entry, and the advisor, turn briefs and subagent model choices do not pick it. The session's selected model is never changed; a cloud model the user selected fails once with the offline message. |
| Remote projects | SSH, WSL and Docker connections are child processes and are refused like any other connection. |
| Remote Node.js runtime download | Connecting a remote workspace whose platform's pinned Node.js runtime is not cached on this Mac is refused before any request: "Work offline is on, so Orvlet did not download Node.js <version> for <platform>…" (`specs/ssh-remote-workspaces.md`, "Node.js runtime on demand"). A cached runtime is still used. |
| Remote images of an opened Markdown file | The Chromium row above: a previewed Markdown file loads remote images by default (`specs/standalone-desktop.md`), but while Work offline is on Main cancels every non-loopback image request of the app window before it is sent, so the image shows as unavailable; loopback images still load. |

Seatbelt counts this Mac's own interface addresses as local, so a child process may still reach a
server on this Mac through its LAN address; the Node guard is stricter and allows loopback names
and addresses only. On-device helpers (voice, Computer Use, Spotlight, on-device Foundation Models, PDF text, training) work on device
and make no network requests (`apple-private-cloud-compute` is cloud-backed and stays opt-in and unavailable in Work offline). The Apple data helper reads and writes on this Mac, except four
connector tools that reach the network through macOS services the offline guard cannot see:
`maps_search` (MapKit sends the query to Apple), `messages_send` (Messages sends the iMessage),
`shortcuts_run` (a shortcut may do anything) and `music_control` (play can start streaming; the
whole tool is refused). While Work offline is on, the agent's MCP client refuses these four with
"Work offline is on, so <tool> is not run…" before the helper is called. The check is in the MCP
connection pool's `callTool` and in the Node MCP adapter's `callTool`, so it covers every call path:
agent tools, the MCP tool inspector and MCP Apps. It recognizes the helper by the binary it runs
(`orvlet-apple-data`), whatever the server is called, and also by the reserved name `apple_data`
(`APPLE_DATA_NETWORK_TOOLS`, `appleDataOfflineRefusal`; verified in
`tests/standalone-apple-connectors.test.ts`). `maps_directions_link` only builds a link.

### Not covered

Work offline keeps Orvlet's own network paths off the network. It is not an air gap against a
program that tries to get out, and these paths are known to stay open:

- **Worker threads.** The guard patches Node's modules in the thread that installs it; a
  `worker_threads` Worker in an Orvlet process gets fresh modules without the guard. Orvlet's own
  workers make no network requests; code that a plugin or tool runs in a worker is not refused.
- **macOS system services from a wrapped child.** The offline Seatbelt profile refuses the child's
  own IP traffic, but not requests it hands to system daemons over Mach services: `open <url>`
  (Launch Services opens the default browser), `launchctl` jobs, `nsurlsessiond` background
  transfers, Software Update and similar daemons connect on the child's behalf.
- **Chromium WebRTC and other non-HTTP traffic of web pages.** The request filter sees http(s),
  ws(s) and ftp requests; WebRTC peer connections (UDP, STUN/TURN) of a page in the built-in browser
  are not refused.
- The user's own integrated terminal (the shell they type in is theirs), remote Linux hosts reached
  over SSH (the switch is a desktop setting of this computer), and non-Orvlet programs.
- **Retries inside a workflow run.** Workflow actors use an unbounded model retry budget and retry
  every failure the workflow failure policy does not stop on, so a request refused by Work offline
  is retried there (each attempt is refused before sending and recorded) until the run is stopped.
  Their model choice by name does not pick a model outside this Mac while the switch is on.

## Feature availability (row 2785)

Settings → Privacy & network → Work offline lists what works with a local model and what is unavailable while the
switch is on (`packages/shared/src/offlineFeatureMatrix.ts`; the list follows the enforcement table above). It shows
"What works when you work offline" with the switch off and "What works right now" with it on. Works: chat and agent
tasks with a local model, agent file/shell/git tools, Orvlet Engine models, memory and on-device search, dictation,
computer use, Model Studio on local models, the built-in browser on localhost. Unavailable: cloud providers, web search
and fetch, model search and downloads, remote projects, Engine LAN sharing, connectors/GitHub/remote MCP, internet pages
in the built-in browser, update checks.
Verification: `packages/shared/test/offlineFeatureMatrix.row2785.test.ts` (ids, groups) and
`tests/fixtures/offline-main-flows-real-app.row2785.mjs` (real app, Work offline on, scripted loopback model: a chat
turn, a Bash tool that writes a file, a refused outside connection, the Settings list, and an audit log without an
allowed non-loopback connection).

## Audit log

- Every guard appends to `network-audit.jsonl` next to the settings file, one JSON line
  `{ time, process, pid, host, port?, decision }` per decision, with host and port only (no path,
  query, header or body). Refused connections are always recorded; allowed ones only while
  **Record every outbound connection** (`networkAuditLog`) is on. The same host, process and decision
  is recorded at most once a second. The file starts over beyond 2 MB (the previous one is kept as
  `.1`). Blocked attempts inside a child's Seatbelt profile are refused by the kernel and are not
  in this log.
- The fetch of a default marketplace catalog (`specs/plugin-sources.md`, "Default marketplaces")
  appends an entry with `marketplace` (the `owner/repo`), host `github.com`, port 443 and decision
  `allowed` even while **Record every outbound connection** is off. While Work offline is on that
  fetch is not started, so no entry (allowed or blocked) is written for it.
- **Settings → Privacy & network → Work offline** shows the switches and the newest 200 entries
  from this Mac's Host (`ISystemService.getNetworkAudit`).

## Verification

- `tests/offline-guard.test.ts` (a child process with the guard, real Seatbelt on macOS, real
  bubblewrap on Linux, where the child's LAN and loopback `curl` are refused too): fetch to
  this Mac's LAN address and a DNS lookup fail with `EOFFLINE`; loopback works; a child `curl` to an
  RFC 5737 address is refused by the profile before sending anything; refusals are in the audit
  file and allowed connections are not; turning the switch off in the file restores the network
  without a restart.
- `tests/offline-seatbelt-dns.test.ts` (macOS only, real `sandbox-exec` with
  `buildOfflineSeatbeltProfile`): a child's `getaddrinfo` of an outside name fails, `localhost`
  still resolves, a TCP connect to an RFC 5737 address fails with `EPERM`, and a loopback HTTP
  server still answers.
- `tests/offline-guard-gaps.test.ts` (a child with the old marker in its environment): the marker
  is gone from its environment and never reaches a grandchild; its children are wrapped whether
  they inherit the environment or carry `ORVLET_OFFLINE_SELF_GUARDED=1`; only a registered exact
  spawn is exempt, and only once; a child `curl` cannot connect; resolver queries (callback,
  promise and `Resolver` forms), `lookupService`, UDP `connect`, a send
  on a connected UDP socket and a custom lookup that answers `localhost` with the LAN address all
  fail with `EOFFLINE` and are recorded. Nothing leaves the Mac even if the guard fails.
- `apps/orvlet-cli/packages/bootstrap/test/offline-mode.test.ts` (a real app, a scripted loopback
  model, real sandbox-exec): fetch, an MCP HTTP server, WebFetch, an unsandboxed `curl` and a
  sandboxed `curl` with network on all fail; the outside server receives nothing; each refused
  connection is attempted once; the loopback model still answers.
- `apps/orvlet-cli/packages/adapters/test/offline-model-refusal.test.ts`: a model request refused
  by the real guard through the AI SDK (an RFC 5737 address, one connection attempt, recorded as
  blocked) is classified as a network failure with the offline message that is neither retryable
  nor a fallback trigger; other connection failures keep their classification.
- `apps/orvlet-cli/packages/bootstrap/test/offline-model-fallback.test.ts` (a real app, the guard on,
  a loopback model that is out of quota and names a model on this Mac's LAN address as its
  fallback): the catalog marks models outside this Mac unavailable only while the switch is on; the
  failing turn never connects to the fallback model; the same model selected directly is refused
  once with the offline message, without retry, and the refusal is in the audit log.
- `scripts/verify-network-coverage-row159.mjs` (parity row 159, with Work offline **off**): launches
  a real app bundle with a scratch HOME, the mock keychain, `networkAuditLog: true` and one custom
  provider pointing at a scripted loopback model. From the first moment it samples every socket of
  the whole process tree (pre-start, Main, Host, renderer, GPU and network service, agents) with
  `lsof` every 100 ms and reads the guards' audit log. It fails if any process connects to an
  address outside loopback. Sampling can miss a socket that opens and closes between samples, and
  the audit log does not see Chromium's network service, so a pass means none was observed, not
  that none is possible.
- `scripts/verify-provider-catalog-file-row159.mjs` (parity row 159) asserts this audit log in a real
  app with `networkAuditLog: true`: no entry through two launches and an idle period, then, with
  Work offline switched on in Settings, a connection from Main to 192.0.2.1:9 and an image request
  of the window to a `.invalid` host are refused before sending, are the only two entries, and
  appear in **Settings → Privacy & network → Work offline**. The window's `fetch` to an outside host
  is already refused by its Content-Security-Policy (`connect-src`), before Main's request filter.

## Private inference on this Mac

Orvlet's private inference is a task answered by a model on this Mac while Work offline is on: the
prompt goes only to a loopback endpoint, the task stays in the agent database on this Mac, and the
user can see both. It makes no claim about a hosted provider's retention, safety review or
confidential computing; those are another company's server-side terms that Orvlet cannot verify.

- **Disclosure.** `/session` (`specs/model-cost-and-budgets.md`) shows where the task is stored
  (**Stored in**), every provider and model that served the task's requests with its endpoint
  (**Model requests**, naming the model the server reported it served, with the configured model as
  a secondary line when they differ: "On this Mac (127.0.0.1:port)", "On your local network", "Cloud", "Not
  configured on this Mac" or, in a remote workspace, "Sent by the remote host"), whether Work
  offline is on, and this Mac's configured transcript **Retention** (kept until deleted or deleted on
  close for a temporary chat, auto-archive, how model input/output records are kept) and
  **Encryption** (off, on with or without titles, key unavailable, a conversion; model input/output
  records are never encrypted). It never states a hosted provider's retention or encryption.
  Settings → Privacy & network shows the connection log.
- **Storage scope.** Everything a private task writes stays under the data directory of the run
  (`ORVLET_DATA_BASE_DIR`/HOME): the agent database, the model input/output rollout, logs, the
  plugin cache and the active copy of the built-in provider catalog. The standalone CLI reads its
  packaged catalog where it is installed (which may be read only) but keeps the active copy, its lock
  and its watcher under `<data>/.orvlet/v2/runtime/provider/`; nothing is created next to the
  packaged file.
- **No remote fallback.** Work offline does not change the session's selected model, but a turn
  never falls back to a model outside this Mac: such fallback entries are unavailable while the
  switch is on and are skipped (see "Model requests of the agent" above), and a refused request is
  never a fallback trigger and is not retried within the normal retry budget (a workflow run's
  unbounded budget is listed under "Not covered"). A task that only a local model answered
  therefore lists only that model under **Model requests** and has no "Switched to …" notice.

Verification: `tests/fixtures/offline-private-inference-real-app.mjs` (parity row 1357). It needs
llama.cpp's `llama-server` (`ORVLET_TEST_LLAMA_SERVER`, default `/opt/homebrew/bin/llama-server`)
and a chat model already on this Mac (`ORVLET_TEST_PRIVATE_GGUF`); it downloads nothing. It starts
`llama-server --offline` on a free loopback port, launches the app (the packaged app when
`ORVLET_PACKAGED_EXECUTABLE` names its executable) with an isolated HOME, the mock keychain,
`offlineMode: true`, `networkAuditLog: true` and that server as the only provider, and samples
the sockets of the app's process tree with `lsof` every 200 ms. It requires that the local model
received the chat request and its answer appears in the task; that every audit entry, allowed or
refused, is loopback and the model's port is among the allowed ones; that no sampled socket left
loopback; and that `/session` shows the task stored under the isolated HOME, only the local
provider under **Model requests**, the GGUF file name llama-server reported as the served model
(with "Configured as fixture-model" below it), "On this Mac (127.0.0.1:port)" for it, Work offline
on, and no fallback notice. It writes `receipt.json` and screenshots of the answer and the
disclosure next to the run's HOME.

The same run then exports that task through the plain **Export…** dialog as redacted JSON
(`ConversationExportDialog.tsx`, `buildConversationExport`; unsigned, so no audit entry is needed),
with the save chooser answered in Main, and compares the saved file field by field with the rendered
panel it just read, using `compareExportWithSessionDisclosure` in
`tests/fixtures/session-export-agreement.mjs`. The request carries a synthetic key and a synthetic
home-folder path. The run requires that: the saved bytes are the dialog's preview; the panel shows
one provider and one configured model (the JSON format records neither, so it can name no other);
the panel's served model has "Configured as …" below it; the exported user prompts equal the panel's
count and its answers are at least one and no more than the panel's assistant messages; the export
is marked redacted, contains neither synthetic value, and the redaction count the dialog showed is
the number of markers in the file; the file is plaintext and the dialog's own "not encrypted"
warning, read from the page, is present exactly when the panel's Encryption row says "On" (this
profile has encryption off, so the warning must be absent); neither side states a retention,
encryption or hosted guarantee; and, observed outside the UI, the panel's endpoint is one the
sampled sockets of the app reached, its served model is the one llama-server lists at `/v1/models`
(as a file name), and its storage path is a file on disk. The receipt records every field.
`packages/ui/test/sessionDisclosureExportAgreement.row1357.test.tsx` shows that each field of this
comparison fails on a disagreement, for the Task bundle and the JSON format.

Headless verification under a kernel profile: `scripts/verify-private-inference-seatbelt.mjs
--model-file <GGUF>` runs the built CLI (`orvlet --prompt`) inside `sandbox-exec` with a profile that
allows only loopback connections (the DNS resolver socket is refused, so no name lookup can leave the
Mac) and only file writes inside one declared scope directory, with llama-server serving the model in
a loopback-only profile. A self-check first shows that the profile refuses an outside write and an
outside connection. Three runs, each with its own HOME under the scope: a real local model answers a
request that carries a random canary (no audit entry and no sampled socket outside loopback, no
JavaScript write attempt outside the scope, the canary stored only under the scope); a local model
that answers 429 `insufficient_quota` with a fallback on another machine, Work offline on (the runtime
logs `model.fallback.skipped` with the offline reason, no connection attempt, no switch); and the same
with Work offline off as a control (the runtime switches and the guard audits the attempt, which the
kernel profile refuses). After the answer run, the same HOME exports the answered task with the built
CLI's `/export --format bundle` (`--resume <session>`, the same profile; the request also carried a
synthetic `sk-proj-…` key and a `/Users/…` path): the export run makes no model request and no
connection outside loopback and writes only inside the scope; the bundle is mode 0600, holds the
request (its canary) and the answer, and has both synthetic values redacted; the task's recorded model
requests (`model_usage`, the source of **Model requests**) are only the local provider and model at
its loopback address; and the configuration matches the **Retention** and **Encryption** rows (no
auto-archive, bounded model input/output records, at most three files, encryption off with the
transcript stored only inside the scope). A bundle written by a resumed headless run has no
`settings.model` (the runtime has no explicit session model selection), so the model is compared
through the recorded requests. It writes a JSON receipt.
