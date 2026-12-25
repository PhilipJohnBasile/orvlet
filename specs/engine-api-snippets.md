# Engine API examples

## Surface and ownership

Settings → **Engine API** is a desktop-only page with OpenAI, Anthropic and Ollama
tabs. It is separate from Model library, whose existing discovery flow starts the
engine. Reading this page, its examples, or its credentials never starts an engine,
loads a model, changes settings, or contacts an external host. An explicit link can
take the user to Local models to start/load the engine.

Main remains the only engine process/token owner. The page calls typed public
provider-settings operations through the Local Host's existing private engine
bridge; all request/reply data is runtime validated. UI clipboard access uses
`IPlatformService`. Remote workspace services cannot supply an engine endpoint.

The read-only snapshot includes process state, version, an opaque per-start epoch,
the owned loopback origin, supported wire protocols and the exact IDs/capabilities
currently returned by the running engine's authenticated `/v1/models`. Aliases are
preserved; an embedding example is offered only for a model the API currently
advertises as an encoder. A generic MLX/GGUF backend is not evidence that an
arbitrary model accepts embedding requests. Loaded state is shown when supplied.

The current native handshake advertises OpenAI/Anthropic but predates the Ollama
and health capability labels. Main therefore uses bounded, authenticated read-only
`/api/version` and `/health` probes on its owned loopback process to establish those
routes. Redirects are refused, responses have a byte limit and timeout, and the
captured process identity is checked again after every asynchronous snapshot read.
No speculative inference probes are sent. The native backend is unchanged.

## Examples and credentials

The page supplies copyable cURL and JavaScript `fetch` examples for advertised
chat protocols, model discovery, native health and supported text embeddings.
Model choices come from current API capabilities. OpenAI and Anthropic chat may
load a selected model. The native Ollama chat adapter does not load or replace
models, so its chat operation offers only IDs (including aliases) with current
`loaded: true`; the page explains the explicit Local models load prerequisite.
The server remains the final authority if a model unloads after a copy. Examples contain a fixed sample
prompt/input and the environment reference `ORVLET_API_KEY`; the token is never
inserted into an example, persisted, logged, or included in ordinary snapshots.
Shell literals escape model IDs and JSON correctly; JavaScript uses JSON string
literals. A stopped/unavailable engine has no runnable endpoint or example.

**Reveal key** and **Copy key** are separate explicit actions. Main accepts only
the exact current epoch and refuses stale requests after stop/restart. Revealed
credentials are transient and cleared on Hide, page hide/unmount, error, or epoch
change. Copying a snippet revalidates the current snapshot/epoch/model before
writing to the clipboard; stale requests never copy another epoch's credential.
A copied key remains under the user's clipboard/terminal control and expires when
that engine process ends. Orvlet does not save shell environment configuration.

While visible, the page refreshes read-only status at most once per two seconds,
with one read in flight per current service generation (explicit actions share a pending read).
A synchronous action token admits one reveal/copy at a time, including rapid
activations before a React render. An old action cannot release a newer action
after service/visibility/epoch cleanup. Failed reads synchronously invalidate the callback generation, clear runnable state and stop automatic
refresh until explicit Retry. Service/epoch changes and closing the page fence
late reads and credential results. Polling does not start stopped engines.

## Acceptance

- Protocol/supervisor tests: stopped reads/reveal never start; expected epoch and
  current process are rechecked after awaits; no tokens in snapshots; capability
  and per-model embedding filtering; malformed/oversize/redirected responses fail
  closed; no remote endpoint construction.
- Snippet tests: valid cURL/fetch bodies, shell/JavaScript escaping, exact alias IDs,
  protocol-specific auth/route/body shape, and no literal token in defaults.
- UI tests: stopped state, explicit reveal/copy, hidden-page clearing, stale
  service/epoch response rejection, and clipboard failures.
- Actual source Electron: page opening while stopped leaves engine stopped;
  explicit Start/Load elsewhere supplies current state; copied cURL/fetch requests
  execute against cached MLX and GGUF fixtures; stop/restart invalidates old key
  and endpoint; fixtures keep tokens out of receipts. Source-built acceptance is
  separate from signed-package and model-quality claims.

### Qualified source desktop receipt (2026-09-27)

The actual Settings page and its normal Local Host/Main routing passed with real
clipboard access and bundled Engine SHA-256
`4707ae857ba27571e5c9f3e1d7dc76b221665cc36da562849e23607dd3ba6a76`.
Receipt:
`$TMPDIR/orvlet-acp-test-wJdLvH/receipt.json`
(and `engine-api.png` beside it). Root ran
`node --import tsx scripts/verify-engine-api-host.mjs`; exit 0, seven assertion
groups, 21 exact copied requests, no renderer errors:

- Opening the page and waiting through automatic refresh leaves the Engine stopped.
- Explicit Copy key and Reveal/Hide use the actual process credential; default
  examples omit it. Stop removes runnable examples; restart rotates the key and
  refuses the prior key with HTTP 401.
- Cold Ollama chat is omitted with the explicit load hint, and a direct cold
  request returns the native HTTP 404 without loading a model.
- Read-only Qwen3-0.6B MLX 4-bit and GGUF Q8_0 fixtures generate nonempty answer text
  through both cURL and fetch for all three protocols: twelve requests, all ended
  normally (`stop` / `end_turn`), including genuine configured alias IDs.
- Four copied embedding requests return finite 384-dimensional BGE vectors. Ollama
  was exercised first with a cold configured encoder (`load_duration` 26,021,542 ns),
  then warm (`0`); OpenAI embeddings also passed. Catalog and health examples pass.
- Fixture model artifact hashes remain unchanged. Tokens are excluded from receipt,
  logs and screenshot; fixture clipboard cleanup runs on exit.

Fourteen focused Main/bridge/schema/snippet/hook checks passed independently in the
worker and root, including actual shell/JavaScript quoting, model capability rules,
response bounds, stale epochs, synchronous duplicate-action admission, service and
visibility changes, and poll-failure fencing before React cleanup. Scoped TypeScript,
source desktop build and architecture checks passed. Root full typecheck and lint
passed (86 existing warnings, zero errors). These checks qualify this page and the
named cached models; they do not claim every model architecture, signed-package
acceptance, arbitrary provider APIs, model quality or throughput improvements.

An initial fixture run (`orvlet-acp-test-aozcsE`) passed the stopped-page check but
could not locate the Engine because it launched the raw `out/main/index.js`, making
Electron's app root wrong. The successful run launches `packages/desktop` through
its package manifest and the normal development resource resolver; no product
resource-path override or native source change was used.

## Parity pass 4B updates

- `CodingToolIntegrationsCard` receives a dedicated live OpenAI-compatible chat model id from
  `EngineApiSection` (never an embedding-only model), and disables **Copy** when no valid chat
  model or running loopback origin is available.
- When `running.capabilities` includes `"responses"`, the OpenAI tab also offers a non-streaming
  `POST /v1/responses` example (`input`, `max_output_tokens`, `stream: false`).
- `EngineApiSection` and its `SettingsGroupCard` panels follow flush `py-4` row spacing and
  `break-words` snippet wrapping.
