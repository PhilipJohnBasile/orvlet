# Kapitsa as a local provider (row 2150)

Status: implemented for Orvlet's provider surface; a real Kapitsa binary is not part of this
repository, so the acceptance below is proven against a loopback server that reproduces the
Anthropic Messages wire (receipt `docs/parity-workstreams/receipts/k4b-20261029/2150/`). The wire
shapes were corrected on 2026-11-03 against the Kapitsa 0.2.26 source, checked out read-only for study (not part of this repository; Kapitsa's copyright and Apache-2.0
license stay with it). The 0.2.18 doc-based fixture had two wire errors, fixed below.

## What the row asks

Orvlet adds a running Kapitsa server started with `--private`, an API key and
`KAPITSA_NO_AUTO_UPDATE=1` as a local provider, lists its models, and completes a streamed
Anthropic Messages chat with a tool call. The key never appears in logs.

## What Orvlet adds

- **Built-in template `kapitsa`** (`config/provider/orvlet-builtin.json`): Anthropic Messages API
  at `http://127.0.0.1:8000` (Kapitsa's documented default and Homebrew service port), API-key
  access required, with the start command in the key hint. The template is found by the same
  "Add provider" picker as every other local runtime; the user supplies the key.
- **Local runtime detection.** Port 8000 is already scanned for generic compatible servers. The
  Kapitsa candidate is reported only when two keyless answers name Kapitsa: `GET /health` is the
  fixed `{"status":"ok"}`, and `GET /cluster` (also keyless) returns the cluster record — an
  object with a numeric `proto`, the Mac's `chip` name, `budget_gb` and `tok_s`. An earlier draft
  gated on a `Server: cpp-httplib` header; the 0.2.26 source sends no `Server` header at all
  (cpp-httplib appears only in its client User-Agent), so that gate could never match a real
  server. A key-protected Kapitsa therefore appears as "running, needs a key" instead of being
  mislabelled or probed with the wrong auth.
- **Model listing.** `GET /v1/models` with the key is read as the Anthropic listing. Kapitsa's
  extra facts are used where Orvlet has a place for them: `active` marks the resident model; the
  serving window on this Mac is `min(context_length, context_fit)`, where `context_fit` is an
  **integer token count** (the positions one conversation can hold under the memory budget), not
  a boolean — the 0.2.18-based draft had the type wrong. All three numbers (`context_length`,
  `context_fit`, `slots`) appear only on the active entry. Chat models are marked tool-capable
  because Kapitsa renders and parses tools on its Anthropic, Chat Completions and Responses
  surfaces. Discovery honors explicit non-Kapitsa `owned_by` values first so unrelated servers that
  declare another owner (or carry a single generic `active` or `downloaded` boolean) are never
  misclassified as Kapitsa; a listing is recognised as runtime `kapitsa` only from explicit
  `owned_by: "kapitsa"`, from a distinctive combination of Kapitsa fields (`context_fit` paired with
  `active`, `downloaded`, `slots`, `context_length` or `max_context_length`, or both `active` and
  `downloaded` paired with a Kapitsa serving-capacity field), or from Kapitsa's local keyless
  `/health` + `/cluster` signature.
- **Streamed chat with tools.** The provider path is unchanged: Orvlet's Anthropic adapter sends
  `POST {base}/v1/messages` with `tools` and `stream: true`, and reads `message_start`,
  `content_block_*` (text and `tool_use` with `input_json_delta`) and `message_stop`. A tool call
  arrives as a normal tool-call event.
- **Credentials.** The key is sent as `x-api-key` (Anthropic auth), held only by the request,
  registered with the credential redactor and never logged. Discovery carries it for the single
  list request and does not return it.

## Acceptance and proof

1. The bundled catalog contains the `kapitsa` template with the Anthropic API, loopback 8000 and
   required API key.
2. A loopback server that requires the key lists its models through `discoverProviderModels`; the
   result is runtime `kapitsa`, the serving context, the resident flag and tool support.
3. `probeLocalRuntimes` reports the Kapitsa template when the keyless answer names Kapitsa and
   reports "needs a key" without inventing a model list.
4. The real `AiSdkModelAdapter` (provider id, registry config, key) completes a streamed Messages
   request that returns text and a `Read` tool call; the server sees `x-api-key` and the request
   has `stream: true` and `tools`.
5. Every log line captured in that run is free of the key.

## Limits

- Kapitsa is third-party (Apache-2.0, Nace AI). Orvlet neither downloads nor launches it; the
  user starts it with `--private --api-key KEY` and `KAPITSA_NO_AUTO_UPDATE=1`, as the template
  hint says. Orvlet never starts Bonjour/cluster mode.
- No real Kapitsa binary exists in this repository or on this Mac (the 0.2.26 source checkout is study material only; it is not built, run or vendored). The missing
  run is named in the receipt: `kapitsa serve --private --api-key <key>` on `127.0.0.1:8000` with
  a downloaded model, then the same streaming/tool turn through the app.
- Without `--allow-switch` Kapitsa ignores the request's `model` field and always serves the
  resident model (responses echo the served id); non-active listing entries are therefore shown
  but are not servable until switched to. Orvlet does not model that distinction yet.
- The Anthropic listing is the only surface added. Chat Completions and Responses stay reachable
  through the generic "Other local OpenAI-compatible server" template if a user wants them.
- Kapitsa reports `slots` but Orvlet's provider model has no per-model concurrency field; the
  number is not shown and does not change scheduling.

## Executed

- `pnpm exec tsx --test tests/kapitsa-local-provider-row2150.test.ts` — 3 tests, 3 pass, 0 fail
  (1.09 s): catalog, discovery (runtime `kapitsa`, context 262144, loaded, tools) and the real
  Anthropic adapter streaming text plus a `Read` tool call with `x-api-key`; captured logs contain
  no key. Raw output:
  `docs/parity-workstreams/receipts/k4b-20261029/2150/test.log`.
- 2026-11-03, after the 0.2.26 source corrections above (cluster-based detection, integer
  `context_fit`, fit-capped serving window — the fixture now lists `context_length` 1048576 with
  `context_fit` 262144 and discovery still reports 262144): the same command passes 3/3 against
  the corrected fake, which no longer sends any `Server` header.

## Not run

- A real Kapitsa server and model.
- The desktop Electron picker against a live Kapitsa instance (the catalog and discovery paths
  are covered by Node tests; a real server would exercise the same UI).

## Real-server run (2026-11-10)

Kapitsa 0.2.26 (`1b0b577c`) was built from source into an external scratch build volume (not
vendored) and run as `KAPITSA_NO_AUTO_UPDATE=1 kapitsa serve --private --api-key <key> --model <Qwen3.8-27B 4-bit folder>`
on 127.0.0.1:8000. `docs/parity-workstreams/receipts/row2150-20261110-w2-blocked/real-server.mts` ran Orvlet's own code
against it: the keyless scan identified `kapitsa`, `discoverProviderModels` listed the models with the key, and the real
`AiSdkModelAdapter` completed a streamed Messages turn whose `Read` tool call arrived as a `tool_call` event with no
key in any log line.

## Kapitsa 0.2.40 and Ollama's API (2026-12-11)

The installed Kapitsa 0.2.40 also answers Ollama's `/api/version`, `/api/tags` and `/api/ps` (key required with
`--private`). Discovery tried Ollama first and labelled it `ollama` (a real-server run caught it; the 0.2.26 run did
not). `discoverOllama` now probes `/health` and `/cluster` first and steps aside when they match Kapitsa's signature
(`isKapitsaHealthCluster`), so the `/v1/models` listing (with `context_length` and `context_fit`) stays in charge.
Test: `packages/services/test/providerModelDiscovery.test.ts` "row 2150: Kapitsa 0.2.40 ...".
Receipt: `docs/parity-workstreams/receipts/2150-kapitsa-installed-20261211/`.
