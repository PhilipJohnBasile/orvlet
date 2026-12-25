# Recursive Flint in the Model library, rec as a provider, and engine comparison

Ledger rows 2039 (library entry with hardware gate), 2131 (pinned checkpoint revision), 2042 (rec
server as a provider), 2134 (coding-agent tool profile), 2128 (benchmark compare), 2136 (MTPLX
attribution term) and 2135 (three-engine speed receipt). The Flint architecture in the Orvlet Engine
is a separate piece of work (ledger rows 2036-2038); nothing here changes the engine's model code.

Flint is Recursive's Apache-2.0 coding and agent model (49 layers, 256 routed experts, 262,144-token
window). Orvlet never bundles its weights; the user downloads them on demand.

## Library entry and hardware gate (row 2039)

Model library, Browse, always lists a **Recursive Flint (4-bit, Apple Silicon)** card above the search
controls. It makes no request when it is shown: it is built from constants and the local Host's facts
(`getLocalMachineMemory`: physical memory, platform, architecture).

- Source of truth: `packages/shared/src/flint-library.ts` (`FLINT_REPOSITORY`, `FLINT_PINNED_REVISION`,
  `evaluateFlintGate`, `flintDownloadRequest`); UI: `packages/ui/src/settings/model-library/FlintLibraryEntry.tsx`.
- The build is `RecursiveSI/flint-int4` (MLX affine int4, `flint-int4.json` manifest, Apache-2.0), 14
  runtime files and 22,579,862,154 bytes at the pinned revision. rec documents "about 30 GB" of free
  disk, which the card shows as advice.
- Gate, like `rec doctor`: an Apple Silicon Mac (`darwin` and `arm64`) with at least 48 GB of unified
  memory (reported memory within 0.5 GB of 48 GiB passes, because Macs report slightly below the
  marketed size). When the gate fails the card says why ("Flint needs at least 48 GB of unified memory
  ... This Mac has 36 GB") and the Download button is disabled. When the facts could not be read the
  gate is `unknown` and Download stays disabled: it fails closed.
- Disk: the engine checks free space when a download starts (`ModelDownloadManager`, 1 GiB margin) and
  refuses with `disk_full` and a message naming the missing space; the card shows that error.
- The card also shows "On this Mac" when the folder `RecursiveSI--flint-int4` is in the Library and
  "In Downloads" while a download is queued, running or paused. Download uses the existing typed
  `startOrvletEngineDownload` request, so licence admission, resume, checksum verification and atomic
  install are the Library's, unchanged.

## Pinned checkpoint revision (row 2131)

The Flint entry downloads one pinned Hugging Face commit, `3b93f9053b530488405ae9fca51d4900d6ce21f0`
(2026-10-21), and never `main`.

- `OrvletEngineDownloadRequest.revision` (and the Host request `revision`, a 40-character lowercase hex
  commit id) names the pin. The engine's `HubPinnedRevision.details` reads
  `/api/models/<repo>/revision/<commit>?blobs=true` and refuses unless the answer is exactly that
  commit. The current commit is never read for a pin.
- Failure is a typed error `revision_unavailable` ("The pinned revision 3b93f905 of RecursiveSI/flint-int4
  is not available from Hugging Face (...). Orvlet will not use another revision."). A value that is not a
  full commit id is `invalid_input`; ModelScope cannot serve a pin and is refused.
- The download record keeps `revision`, files are fetched from `/resolve/<commit>/`, and resume targets
  the recorded commit, so a later push to the repository cannot change a running download.
- Loading the downloaded build is the Orvlet Engine's Flint architecture (rows 2036-2038).

## rec server as a provider (row 2042)

rec (`https://github.com/recursive-oss/rec`, Apache-2.0) serves Flint on `127.0.0.1:11500` with an
OpenAI-compatible `/v1/chat/completions` and an Anthropic-compatible `/v1/messages`, model `flint`,
behind a bearer token printed by `rec auth token`.

- Detection is part of Settings > Local models' existing scan, which the user starts by opening the page
  or pressing Refresh and which probes loopback ports only. `rec (Recursive Flint)` is one more
  candidate (`providerLocalRuntimeDetection.ts`). The probe carries no credential; rec answers 401 and the
  card reads "Running; it needs an API key to list models".
- Orvlet asks before using it: the card says a rec server is running, that Orvlet has not read or used its
  token, and what adding it does; **Add as provider** stays disabled until the user ticks "Yes, use my
  local rec server as a provider".
- The provider comes from the bundled `rec` template (`config/provider/orvlet-builtin.json`, revision 46):
  `openai-chat-completions`, base URL `http://127.0.0.1:11500/v1`, key required and never bundled. The user
  runs `rec auth token` and pastes the result into the provider's key field; it is stored with the
  provider's other credentials and never written to logs. Orvlet does not read rec's token file or run
  `rec auth token` itself.
- Not covered: the Anthropic-compatible route is not selected by the template (the OpenAI-compatible
  route is); a provider of API type Anthropic can be pointed at the same server by hand.

## Coding-agent tool profile (row 2134)

A per-model **Tool set** (Settings > Model provider > a model > Prompt size area) chooses `All tools`
(the default, absent value) or `Coding agent`. The stored property is `toolProfile: "coding-agent"`.

- `selectPromptProfileTools` (`apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts`) then offers
  only Bash, Read, Write, Edit, Glob and Grep, with the built-in descriptions unchanged, whatever the
  prompt size profile is. Glob and Grep are registered only where search is not embedded in Bash; the
  profile never adds a tool. `ApplyPatch` and `HashlineEdit` stay offered when the model's own edit format
  asks for them. Subagents, skills, web, browser, workflow, answer and connector tools are not sent, and
  tool search has nothing to defer.
- Measured with the real built-in registry (`estimateTokens`): tool schemas Full 76,716, Compact 6,123,
  coding agent 3,868 tokens; first request including the system prompt 84,643 against 11,795. Through the
  real agent runtime and the OpenAI-compatible request path the first request's tool payload is 171,889
  bytes (56 tools) by default and 7,355 bytes (4 tools: Bash, Edit, Read, Write) with the profile.

## Benchmark compare (row 2128)

`orvlet bench compare [--prompt-tokens N] [--max-tokens N] [--runs N] [--output report.md] [--json]
[--engine name=URL] [--model name=id] [--key name=ENVVAR]` (a light command, no agent runtime).

- It probes loopback default ports (Ollama 11434, LM Studio 1234, llama.cpp or MLX LM 8080, vLLM-style
  8000, Osaurus 1337, mlx-serve 11234, rec 11500) plus `--engine` additions (loopback only), and for each
  engine that answers `/v1/models` runs one discarded warm-up and `--runs` measured streamed chat turns
  of the same pinned prompt (`appBenchPrompt`, a unique nonce per run so no cached prefix is reused,
  temperature 0). Engines run one at a time.
- The report is Markdown: per engine the model, prefill tokens/s (prompt tokens over the time to the
  first streamed text), decode tokens/s, first-text milliseconds, peak memory (the largest resident size
  of the process serving the port and its children, sampled every 500 ms) and token counts (the engine's
  usage, or characters / 4 marked "(estimated)"), plus a "Not measured" list.
- An engine that needs a key is measured only when the user names an environment variable that holds it
  (`--key rec=REC_KEY`); the key is never printed, logged or written to the report. The command never
  starts, stops or installs an engine and sends nothing off the Mac.

## Independent Ollama and Magnitude reproduction (row 2007)

Executed 2026-10-30 on an M5 Max / 128 GB / macOS 27.2 (26B123). `orvlet bench compare` (installed
`orvlet 2026.10.20.3`) with `--engine orvlet=… --engine ollama-qwen=…`, `--prompt-tokens 1024
--max-tokens 256 --runs 3`, two full passes:

| Arm | Weights | Prefill tok/s | Decode tok/s | TTFT ms | Peak RSS |
| --- | --- | ---: | ---: | ---: | ---: |
| Orvlet engine 0.1.0 (build `0b5c9e04d`) | `mlx-community/Qwen3-8B-4bit` rev `545dc425` | 2798.8 / 2756.6 | 103.89 / 101.41 | 321.6 / 326.5 | 5.76 GB |
| Ollama 0.40.13 | same model, GGUF Q4_K_M rev `a6adef13` | 2229.8 / 2104.5 | 94.74 / 92.14 | 400.0 / 423.8 | 11.73 / 12.25 GB |

Decode 1.10x, prefill 1.26–1.31x, TTFT 0.77–0.80x, peak memory 2.04–2.13x lower for Orvlet. The
"2x faster than Ollama" claim is **not** reproduced on this workload, so it is not stated anywhere.
Magnitude 0.2.12/0.2.15 refuses Qwen3 outright (`No kernels for the qwen3 architecture` — `magnitude
catalog inspect Qwen/Qwen3-8B-GGUF`), so no Magnitude tok/s exists for this checkpoint. Not run: a
three-arm comparison on one checkpoint all engines support. Receipt:
`docs/parity-workstreams/receipts/w22-20261030/2007/`.

## MTPLX attribution term (row 2136)

Blocked on owner. See `docs/parity-workstreams/receipts/flint-20261026/row2136/DECISION-REQUEST.md`. No
MTPLX code is imported.

## Three-engine speed receipt (row 2135)

See `docs/parity-workstreams/receipts/flint-20261026/row2135/README.md`.

## Hardware gate for M2/M3/M4 Max (row 2188)

The gate (above) is memory- and architecture-based, so an Apple Silicon Mac with at least 48 GB is never
refused for its chip. `evaluateFlintGate` takes the processor name the local Host reports
(`getLocalMachineMemory().chipName`, from `os.cpus()`); for an Apple chip other than M4 Pro, M5 Pro, M5 Max
or newer (`flintSpeedClass` = `reduced`) the verdict stays `available` and carries a `notice`. The Flint card
shows it as "Slower on this Mac: Flint will load on <chip> through the native non-resident decode path ...".
The native non-resident decode path itself is the engine's (row 2036 onward); this row labels it.

## Print-only harness launch (row 2191)

`orvlet launch <harness> --print [--url U] [--model M] [--protocol P] [--key-env VAR]` (a light command, no
runtime) prints `export NAME="value"` lines and the command line for claude-code, codex, opencode, pi, hermes,
goose, aider or open-webui against a local server (defaults: `http://127.0.0.1:11500/v1`, model `flint`),
built with the same `buildAgentLauncherCommand` the Engine API launchers use. It spawns nothing and contacts
no server. Only loopback and local-network URLs are accepted. A key is read from `--key-env` and printed only
as `$VAR`. Without `--print` it refuses (exit 2).

## llama.cpp fallback for the Flint Q4_1 GGUF (row 2173)

`FlintGGUFServingProfile` (engine) holds the documented settings for `flint-int4-q4_1.gguf`: jinja template,
flash attention, f16 K/V cache, batch 256, micro-batch 128, `--swa-full` unset, and refuses a `--swa-full`
request with the typed error `swa_full_not_supported`.

A Flint GGUF load now applies the profile where the load did not choose its own: flash attention is
forced on, the prefill chunk and llama.cpp `n_batch` are 256, the micro-batch stays 128 (a resident
load), and the K/V cache is f16. The engine always renders the GGUF's own template (the `--jinja`
behaviour). `swaFull: true` on the control `load` request is refused with `swa_full_not_supported`
and nothing is mapped. The load writes one stderr line naming the applied settings.

## Client limits follow the engine context (row 2194)

`flintClientLimits(engineContextTokens)` (shared) returns the context (at most 262,144) and a generation budget
of 65,536 that stays whole while the context is at least 131,072 and is halved below that, so it is always
inside the context. `renderAgentLauncherSetup` takes optional `limits` and writes them for OpenCode
(`models.<id>.limit.{context,output}`) and Pi (`models[].contextWindow/maxTokens`); other settings in the file
are kept. Not yet fed by the engine's loaded-context change: callers pass the limits.
