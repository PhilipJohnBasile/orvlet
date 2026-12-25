# Resident memory (row 2842)

Measure first, then cut. `tests/resident-memory.row2842.electron.mjs` launches the real built desktop app (fixture queue), samples
every process under the Electron main process by role (resident set from `ps`, physical footprint from `footprint`, which
includes compressed pages) at idle, after one real task turn, after 60 s idle and after a long idle (default 200 s), and writes
`memory.json`. Compare two builds by running it in each.

## Baseline (2026-11-01, Apple M5 Max, scripted model)

At launch the app holds about 1.84 GB of physical footprint: renderer 344-354 MiB, main 258 MiB, local Host 287-294 MiB, three
`orvlet-cli` agent processes (the chat, plugin and MCP-status lanes) about 747 MiB together, the Node REPL helper 98 MiB and the GPU
process 85 MiB. The chat lane is needed for tasks; the plugin and MCP-status lanes are control surfaces.

## Cut 1: release idle control lanes sooner

The plugin lane was never released and the MCP-status lane waited 5 minutes. Both now release their whole process tree after 2 minutes
without a request (`PLUGIN_LANE_IDLE_TIMEOUT_MS`, `MCP_STATUS_LANE_IDLE_TIMEOUT_MS`); the next call starts them again. The chat lane is
never released while it can hold a task.

Measured after a long idle: footprint 1,205 MiB to 862 MiB (-343 MiB, -28 %), resident set 2,670 MiB to 1,914 MiB (-756 MiB), agent
processes 3 to 1. Receipts: `docs/parity-workstreams/receipts/n5-20261031/2842/{before-long,after-long}/memory.json`.

## Cut 1b: 30 seconds

The two control lanes answer the startup queries and then wait; they now release after 30 seconds (`PLUGIN_LANE_IDLE_TIMEOUT_MS`,
`MCP_STATUS_LANE_IDLE_TIMEOUT_MS`). One minute after the task, footprint went from 1,436 MiB (2-minute timeout run) to 933 MiB
(-503 MiB, -35 %), resident set 2,846 MiB to 1,988 MiB; after a long idle 849 MiB (before the cut: 1,205 MiB). The next use of
plugins or MCP status restarts the lane. Receipt: `.../2842/after-30s/memory.json`.

## Cut 2: no control lane before a surface needs it

Three launch-time callers started the control lanes although nothing on screen used their answer:

- `ProjectPromptSuggestions` asked the MCP-status lane for connector chips. It now reads the project's MCP configuration files first
  (no process) and asks the lane only when a server that is not turned off is listed. A read failure keeps the old behaviour.
  Known tradeoff: connector chips for servers that only a plugin provides no longer appear on an empty-composer project with no
  configured servers; the Connectors menu and MCP settings still list them on open.
- `usePluginPanelCommands` listed plugin surfaces on every pane; `/panel` acts only inside a session, so a pane without a session
  now lists nothing.
- `PluginLoadFailureNotices` read `plugins/list` for a pane without a session; it now renders only when a session exists (a failed
  plugin is shown once the first task starts).

Unit: `packages/ui/test/connectedAppPromptSuggestions.v153-row-873.test.ts` (`hasConfiguredMcpServers`).

Measured on the real built app (same fixture, scripted model, Apple M5 Max): at launch the footprint went from 1,845 MiB to
1,347 MiB (-498 MiB, -27 %), agent processes 3 to 1 (745 to 251 MiB). After one task turn 1,771 to 1,519 MiB (two agents: the
session's pane then reads plugin metadata, as intended). At +60 s 941 MiB (before this cut 933 MiB, same within noise) and after the
long idle 847 MiB (849 MiB before): the saving is at launch and during the first minute, not in the steady idle state. Receipt:
`docs/parity-workstreams/receipts/n5-20261031/2842/after-lazy/memory.json` (before: `.../after-30s/memory.json`).

## Cut 3: the Node REPL helper starts on its first call

`node_repl` (the `orvlet-node-repl-mcp` helper, 88-98 MiB footprint) was connected at session start and stayed resident. Its
`McpServerConfig` now carries `deferredTools`, the static `tools/list` answer (`NODE_REPL_STATIC_TOOLS` in
`@orvlet/contracts/tools/node-repl`, which the server itself also answers with, so the two cannot drift). The MCP adapter registers
such a stdio server as connected with those tools and no process (`registerDeferredServer`); the first `callTool` starts it
(`activateDeferredServer`): concurrent first calls share one start, later calls reuse the process, and a failed start rejects the
call with `MCP server <name> failed to start: <reason>`, leaves the tool offered and retries on the next call. `pingServer` answers
true for a deferred server so the pool does not start it. A lost connection later is re-made for real (`reconnectForCall`
drops `deferredTools`). The tool list, schemas, fingerprint and approvals are unchanged.

Idle release (row 2842 follow-up): after the first call starts the helper, 5 minutes without a tool call
(`MCP_DEFERRED_IDLE_RELEASE_MS`; every call restarts the wait, a call in flight is never interrupted) release the whole
process through `disconnectServer` and list the server from its static tools again, so the tool stays offered and the next call
starts the helper once more. REPL variables therefore do not survive an idle release, exactly as they do not survive the helper
dying today. A ping is not a use and does not restart the wait. Only a server that was registered deferred is ever released this
way; a connection re-made after a crash (`reconnectForCall`) runs until the session ends, as before.

Unit: `apps/orvlet-cli/packages/adapters/test/mcp-deferred-connect.test.ts` (no process before the first call, descriptors equal a
live connection, three concurrent first calls spawn once, spawn failure error and retry, idle release stops the process and the
next call starts it again).

Real built app (`tests/resident-memory-repl.row2842.electron.mjs`, scripted model, Apple M5 Max): no `node-repl-mcp` process at
launch or after a plain task turn; a second turn where the scripted model calls `mcp__node_repl__js` (after the normal browser
approval) returns `repl-ok 42` and leaves one `node-repl-mcp` process (110 MiB footprint). Footprint at launch 1,347 MiB (helper
resident, 98 MiB) to 1,246 MiB; the other differences are noise between runs. Receipt: `docs/parity-workstreams/receipts/n5-20261031/2842/repl-lazy/memory.json`.

## Cut 4: less code loaded at start (small)

Measured first: the Local Host's module graph alone (importing the built `host/index.js` under Electron-as-node) takes the process from
59 to 215 MiB resident, 63 MiB of it V8 heap (zod schema objects, closures, bytecode and about 20 MiB of script source strings). Loading
`@modelcontextprotocol/client` costs about 20 MiB, `ssh2` 10 MiB and `node-forge` 5 MiB when measured alone. Three loads now wait for first
use: the MCP Events client (`await import` in `automationMcpEventsClient.ts`), the app CA generator (`createRequire` in `appCaCert.ts`, only
the first start creates the CA) and ssh2 (`createSshClient` in `packages/server/src/remote/sshClientFactory.ts`, on the first remote
connection). Result: import RSS 215 to 207 MiB, heap used 63 to 58 MiB; in the real app local-host at launch 288 to 283 MiB.

Renderer: mermaid (`lib/lazyMermaidPlugin.ts`, same plugin interface), the xterm terminal (`terminal/LazyTerminalSession.tsx`) and the xyflow
workflow editor (`LazyVisualWorkflowEditor.tsx`) load on first use. Launch JavaScript 11,983 to 11,169 KB (83 to 72 files). Footprint
352 to 349 MiB and JS heap used 73 MiB unchanged: V8 compiles functions lazily, so unused code costs little. Not a memory cut worth claiming.

Not changed: katex/remark-math, `@pierre/diffs` and shiki, codemirror and the markdown stack are used by the chat timeline (a lazy load would
show a flash); the Host's remaining cost is zod schemas and source text; the main process (260 MiB) was not measured. Receipts: `.../2842/base2`
and `.../2842/after-lazy2` (`memory.json` now also holds per-category footprint). Tests: `lazyMermaidPlugin.row2842.test.ts`, `appCaCertLazyForge.row2842.test.ts`.

## Current-source audit and remaining original gates (2026-11-17)

The original criterion remains: a measured app, agent and engine memory budget at idle and under a
real task; large data uses zero-copy transports instead of JSON copies; idle helpers unload; each
new reduction has matched before/after resident-memory evidence from a real run. The old receipt's
"lanes still start at launch" and "REPL stays resident" notes describe superseded source. Cuts 1–4
above remain historical proofs, not new reductions in this candidate. REPL idle release is also
implemented in the adapter and covered by its focused lifecycle tests; the old first-use Electron
receipt does not prove that later idle-release transition.

Remaining gates before this candidate changes behavior:

- Record current source-Electron app/agent roles at idle, during a production task/tool execution,
  and after idle. Disclose the scripted loopback provider, isolated home and mock keychain.
- Measure a newly identified mechanism once before and once after: artifact response serving.
  Main currently reads a complete mounted file even for HEAD, then copies GET bytes into another
  Uint8Array before Response copies them again. This is distinct from all earlier cuts.
- Keep native-engine inference separate. The owner authorized the existing read-only checkpoint
  `$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-0.6B-4bit`, used in place as the exact Engine model
  ID through the existing disposable provider/library fixture. Record the retained executable,
  checkpoint metadata/hashes, process identity, request identity, unloaded/loaded idle and actual
  inference RSS. An absent engine is not a measured loaded-engine budget. Historical engine results
  cannot establish current installed-binary equivalence by themselves. No model download or write
  is part of this run.
- Inventory remaining large-data boundaries honestly. Browser video uses ArrayBuffer structured
  clone in this source (not an ArrayBuffer transfer list), followed by zero-copy Buffer views.
  Artifact mount admission still takes validated Uint8Array IPC data; engine control uses JSON
  descriptors while native model data uses native loaders. A bounded file stream is not a claim
  that Chromium or the kernel never copies bytes. The remaining gate is evidence for the named large-data transport mechanisms; it does
  not require proving the absence of every internal Chromium, kernel or native copy.
- No eager renderer/main cache was identified; no cache reduction is claimed.

### Artifact response serving design (new mechanism)

Main's ArtifactMountStore remains the sole mount owner. The existing protocol handler opens only
an already admitted mount through the store; path parsing, realpath containment, encryption-only
memory mounts, content hashes, per-origin CSP and partition permissions remain authoritative.
HEAD resolves the file and returns headers without reading payload bytes. GET opens a bounded
64 KiB file stream for disk mounts, or enqueues bounded views of the existing immutable mount
buffer for encrypted memory mounts. It does not construct a whole-file Uint8Array/Response copy.
A stream owns its open descriptor until EOF, cancellation or error; cancellation closes it. No
new cache, task state, lease, session identity, service route or permission admission path is added.
An open failure returns the existing bare 404; a later read failure errors the body. A concurrently
removed mount may finish an already opened response, as an earlier buffered response could.
Encrypted mounts never spill to disk. This changes response transport only; mount admission and
all Local Host task/CommandInbox fences stay unchanged. Tests must retain containment, CSP,
encryption and byte-integrity cases and exercise HEAD, slow consumers, cancellation and read errors.

The matched measurement uses one batch per source variant, with the same 18 MiB admitted asset,
16 HEAD and eight GET requests through the actual installed Electron artifact protocol. It records
all failures and RSS samples, and never retries an unchanged failed measurement to select a result.
The original full row remains unqualified until every open gate above has sufficient evidence.

### Current candidate evidence (2026-11-17)

Receipt root: `docs/parity-workstreams/receipts/row2842-memory-20261117/`.
The identical source-Electron artifact fixture ran once on the base and once on the candidate.
It completed a normal approved production Write task with an explicitly scripted loopback provider,
then served a generated 18 MiB fixture asset through the installed production artifact protocol.
Across 16 HEAD requests, 100 ms sampled peak Main RSS was 674.09 → 410.64 MiB (−263.45 MiB,
−39.1%); across eight GET requests it was 1167.84 → 459.11 MiB (−708.73 MiB, −60.7%). All GET
bytes were checked. Phase Main footprints were 512 → 242 MiB (HEAD) and 659 → 246 MiB (GET).
These are request-time reductions from one matched batch, not statistical benchmarks or steady-idle
savings. No earlier cut is remeasured or claimed as new.

The source-Electron native-model task used the exact authorized checkpoint path as the disposable
provider identity, mapped only to the Engine catalog entry whose returned path resolves to that
checkpoint (`library/row2842/_root`). The installed Engine rejects the absolute path as its native
catalog ID; that failed attempt is retained. The successful main request returned HTTP 200 and 27
output tokens (128-token cap), with actual request/process IDs. Fifteen 100 ms RSS samples overlap
the HTTP requests; the largest was 610.03 MiB. Native idle RSS was 56.7 MiB unloaded and 563.3 MiB
loaded. Its largest sampled physical footprint after task work was 2234 MiB; RSS alone understates
its physical/GPU accounting. All checkpoint file hashes, inode/size and modification-time pins
match before and after. The Engine ran behind an explicit model-directory write denial; native
mmap/copy behavior is not inferred from successful inference. The Engine belongs to the existing
external provider/library fixture; this is not a qualification of Main-owned packaged Engine wiring.

`budget.json` records the phase role samples and review envelopes with 25% headroom rounded up to
64 MiB: app excluding agents 2048 MiB RSS, all CLI agents 1408 MiB RSS, this native model 768 MiB
RSS and 2816 MiB footprint. These are measured-workload review budgets, not enforced limits or
claims for other models/hardware. Control agents returned from two to one in the source-Electron
+60 s idle sample. The current native fixture's later idle phase failed because it sent incomplete
configure options; its real inference/role samples remain valid, but a post-inference idle release
was not observed. The fixture source now validates complete options; a separate control-only run
verified the correction without repeating inference. The full corrected native fixture was not rerun.

Full original row disposition: **PARTIAL**. The new artifact serving mechanism and matched RSS
reduction are qualified by the retained source-Electron receipts. The known transport gaps remain:
browser video still structured-clones payloads and mounting still uses ordinary validated IPC.
The original criterion does not require universal absence of Chromium/native internal copies. The existing REPL idle lifecycle has focused source tests and retained
first-use proof, not a new source-Electron five-minute release observation here. No ledger or board
promotion is part of this candidate.


## Gap-only idle qualification (2026-11-17)

`tests/resident-memory-repl-idle.row2842.electron.mjs` uses the existing source-Electron
REPL first-use journey, then observes the unchanged five-minute idle policy. It records
resident/footprint samples before and after release, requires the original helper PID to
leave the app tree, and invokes the same tool again through normal approval to establish
successful fresh-helper reuse. Scripted model responses qualify helper lifecycle, not
model inference. Existing matched artifact measurements remain separate and unchanged.
A passing fixture result is required before claiming this idle transition is observed.


The separate `tests/resident-memory-native-idle.row2842.mjs` proof starts the retained
native binary through the existing supervisor with a model-write denial, catalogs the
exact authorized checkpoint, performs a bounded native chat, then configures the full
options with a 20-second idle lease. It samples native RSS/footprint and requires idle
status with no loaded model after the lease. This isolates native idle release; it is
not another app-provider or managed MLX LM acceptance run. Full model digests and binary
identity are retained before and after; no native rebuild is required.

## Browser Blob-download transport candidate (2026-11-17)

Probe before production: use the dedicated recorder preload, unchanged CSP, sandbox,
context isolation and private session. The trusted DOM sends only Blob URL, size and
sequence descriptors over the existing Main-created port. Main alone admits the exact
owner and URL, chooses a private download destination and cancels unsolicited items.
Require deterministic byte/order checks and real canvas MediaRecorder WebM before any
production transport change. Retain failure without relaxing renderer permissions.

Candidate design, conditional on that probe: the trusted recorder retains at most
256 MiB and 4096 nonempty MediaRecorder Blobs, checking before retention. Overflow is
an explicit recorder failure. On stop it assembles one native Blob and sends one
sequence-zero descriptor; no ArrayBuffer conversion or payload IPC. Main downloads
into its exclusive private output transaction, validates completion and exact length,
and publishes with exclusive output admission. No per-part JS read/append copies.
Main owns the window/session, admission, active DownloadItem and transaction. DOM owns
only bounded encoded Blobs until acknowledgement/revocation or window destruction.
Cancel, abort, renderer loss, timeout and stale completion cannot publish an output;
cleanup cancels owned downloads and deletes only transaction-owned files. A preexisting
output must survive failed admission. This changes no host/task/agent authority or
preload capability. Blob assembly/download does not prove absence of Chromium/kernel
copies or matched RSS improvement. Full row2842 remains Partial pending original gates.

The bounded Electron 41.0.3 probe succeeded after one retained collector admission
correction (`blob:file:///UUID` for the file document). Three deterministic payloads
were byte-exact and ordered; a real canvas MediaRecorder Blob downloaded as WebM;
a foreign owner was rejected and an owned DownloadItem cancelled. Production-owner
runtime evidence then exercised actual target-frame capture, stop/repeated stop,
cancel/abort during capture and download, interruption, renderer loss, size/order/URL
rejection, retention-limit failure and preexisting output preservation. A queued late
download exposed a cleanup race: the closed private session now retains only a
stateless rejection handler. The final gap run covers that rejection, positive MIME
admission and the unchanged 15-second stop/download timeout. Count overflow uses
4097 tiny injected Blob events; byte overflow uses an injected size descriptor to
avoid allocating 256 MiB. These controls qualify guard behavior, not peak RSS.

Receipt: `docs/parity-workstreams/receipts/row2842-blob-download-20261117/`.
The dedicated preload and all security flags/CSP are unchanged. This is direct
Chromium Blob download followed by an exclusive same-filesystem link, with no JS
payload IPC or Main per-part reads/appends. Existing post-recording Duration editing
is unchanged. Full-app presentation, packaged/offline capture, long recordings,
matched RSS and original remaining row2842 gates are not qualified by these probes.


### Recording ownership review repairs

The outer recordBrowserVideo operation must create its own exclusive private directory
before constructing the recorder. Factory output and Duration edits stay inside that
operation directory. Final publication to the historical output name uses an exclusive
hard link, preserving any existing destination. Cleanup only removes the private operation
directory and any final link proven by its device/inode receipt to belong to this operation.
An aborted call before setup never removes a destination. Caller filename IDs are bounded
and cannot contain path separators. Successful publication keeps the existing returned
artifact path and removes the operation directory; no new global ownership registry exists.

Factory setup ownership begins immediately after mkdtemp: session/window/MessageChannel
construction failures dispose any resources already created and remove the transaction.
Partial construction cleanup keeps the closed private session's stateless late-download
rejection fence. Tests must cover construction failure both before and after window
creation, and outer existing-destination preservation through the actual factory.
