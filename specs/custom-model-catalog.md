# Provider model metadata transfer

## Scope

Provider templates and custom provider instances already exist in `Settings → Models`. This feature
lets a user import model metadata from a JSON file they select and export the metadata currently
shown for one configured provider, and add a new provider from a provider catalog file they select
("Add a provider from a catalog file" below). Both are file workflows. Orvlet ships no vendor
catalog: it does not bundle, refresh, download, or query a models.dev catalog, and it never fetches
the selected file's source URL or any URL inside it.

The importer accepts:

- Orvlet's versioned `orvlet.provider-model-metadata` JSON format.
- The provider/model subset of a models.dev `api.json` file. For each provider, model IDs are read
  from the model record's `id`; the map key is not used as an alternate ID.

The current models.dev fields map as follows:

| models.dev                                   | Orvlet model setting                  |
| -------------------------------------------- | ------------------------------------- |
| `limit.context`                              | Context window                        |
| `limit.output`                               | Maximum output tokens                 |
| `cost.input`                                 | Input price per million tokens        |
| `cost.output`                                | Output price per million tokens       |
| `cost.cache_read`                            | Cached input price per million tokens |
| `modalities.input` (`image`, `video`, `pdf`) | Supported image, video, and PDF input |
| `modalities.output` containing `text`        | Text output support                   |

models.dev writes `0` for a limit a model does not have (image, audio and embedding models); a
zero `limit.context` or `limit.output` is read as absent, never as an error. A negative or
fractional limit is still invalid.

Text input stays required by the chat model contract. Audio and other modalities that have no
provider-settings or attachment execution path are ignored and never presented as applied values.
Unsupported models.dev fields, including provider API URLs, request headers, npm modules, and
environment-variable names, are discarded. The Orvlet export format contains only the mapped fields
and the selected provider's ID and name; it contains no URL, API type, credential, or secret.

## Targeting and preview

The selected provider card is the target. A models.dev file can contain many provider records, so
the user chooses which source record to compare with that target. The comparison uses exact model
IDs. The preview separates matching models with actual field changes from unchanged matches and
unmatched file IDs. An unmatched ID never creates a model. Import never removes models.

Only matching IDs and fields that differ enter Apply. An absent source field means “leave the
current value unchanged”; import does not clear a saved value. Applying a file changes only context
window, maximum output tokens, supported prices, and supported modalities. It preserves enablement,
provider endpoint and API type, credentials, provider order, model order, model defaults, tool and
reasoning settings, prompt settings, fallback models, and every other configuration field.

Reading and previewing the file never changes provider state. Apply is a distinct user action. If
the provider or its membership changes after preview, or the provider settings revision is stale,
the operation fails without writing and asks the user to reload and preview again. The accepted
batch is committed in one provider-config repository update; an error cannot leave a partly applied
file.

The dialog captures the target provider ID, settings revision and exact model membership when the
user chooses a metadata file. That identity also governs a read that is still pending. A same-provider
revision or membership change makes the selected preview unusable instead of silently recomputing
it against the new settings. A membership round trip does not restore a preview from an older
revision. The dialog asks the user to choose the file again; a fresh selection creates a fresh preview.
Apply sends the captured revision to the existing provider service, whose authoritative revision and
membership checks remain the final write boundary. No write is admitted by reading or previewing.

## File and persistence boundaries

- The system file picker opens only after the user chooses Import. The Local Host reads the chosen
  file through the existing file service, with a 16 MiB byte limit. Invalid JSON, unknown Orvlet
  versions, duplicate model IDs, invalid numbers, malformed supported fields, and empty updates fail
  closed before Apply.
- The renderer treats file contents as untrusted data and previews only validated, supported
  metadata. The provider service validates the batch again, checks the provider and model IDs against
  the current settings snapshot, then checks the snapshot and personal-config revision inside the
  serialized provider mutation and repository update.
- The Local Host's provider-config repository remains the sole state owner. No transfer file,
  import history, second catalog cache, or new network permission is persisted.
- Export reads the current settings view and uses the platform save-file dialog. It exports only
  supported metadata for the chosen provider. Unset or cleared (`null`) values are omitted because
  the transfer schema represents supported facts as optional, non-null values. Cancel, unavailable
  file access, parse errors, revision conflicts, and persistence failures do not mutate provider
  configuration.

## Add a provider from a catalog file

`Settings → Models → Add provider` offers **Add from a catalog file** next to **Create custom
provider**. The user chooses a local models.dev `api.json` file: for example one they downloaded,
or the copy another tool already keeps on this Mac (OpenCode caches it at
`~/.cache/opencode/models.json`). Nothing is preinstalled, so a user who never chooses a file never
sees a catalog.

- **Reading.** Exactly as metadata import: the file is chosen with the native open panel through
  `IPlatformService.selectFile` (Main shows it, owned by the asking window) and read in ranges
  through the Local Host's file service (`readLocalFileText`), with the same 16 MiB limit checked
  before any byte is read. The dialog has no HTML file input. Cancelling the panel changes nothing.
  Its contents are untrusted data. Invalid JSON or a file with no provider records fails with a
  message; nothing is written.
- **Listing.** Every provider record in the file is listed with its name, ID, model count and the
  endpoint Orvlet would use, with a search field over name and ID. The heading states how many
  providers the file contains. A record that cannot be used (missing name, invalid or repeated
  model IDs, malformed supported metadata) stays in the list as unavailable with the reason; one bad
  record never hides the others.
- **Endpoint and API format.** A record's `api` value becomes the base URL only when it is an
  absolute `http` or `https` URL without user name, password or fragment. The API format comes from
  the record's `npm` package: `@ai-sdk/openai-compatible` → OpenAI Chat Completions,
  `@ai-sdk/anthropic` → Anthropic Messages, `@ai-sdk/openai` → OpenAI Responses. Any other package,
  or a missing or rejected `api`, leaves that part unset and the preview says the user must enter it
  in the provider card, as for **Create custom provider**. Orvlet adds no endpoint of its own.
- **Models.** Every chat model record with a valid, unique `id` becomes a model of the new
  provider, in file order, enabled. Models marked `"status": "deprecated"`, models typed
  `embedding` or `reranking`, and models whose output modalities do not include text (image, video
  and audio generators) are skipped and counted in the preview. A record with no chat model is
  unavailable. Each model gets the supported metadata in the table above (context window, output limit,
  prices, image/video/PDF input, text output); other fields are ignored.
- **Unsafe characters.** A provider ID, provider name or model ID that contains a C0 or C1
  control character (NUL, BEL, tab, newline, ...), a Unicode format character (bidirectional
  embeddings, overrides and isolates such as U+202E, zero-width characters, the byte-order mark) or
  a line or paragraph separator makes the record unavailable with that reason; such text is never
  stripped silently or stored, and a rejected ID is listed with those characters shown as U+FFFD.
  An `api` value containing one is rejected like any other unusable endpoint. Surrounding
  whitespace is trimmed as before. Metadata import applies the same rule to provider IDs, names and
  model IDs read from a file (the file is refused), and the Local Host refuses a catalog creation
  whose provider name or model IDs contain one.
- **Never imported.** Credentials, `env` variable names, `npm` package names, request headers and
  documentation links are not stored. Environment API keys are never used for the provider
  (`specs/provider-neutral-models.md`); the user enters a key in the provider card.
- **Creation.** **Add provider** creates one personal provider (its name made unique as for any new
  provider) with the endpoint, format, model membership and per-model metadata in one provider-config
  repository update; a failure writes nothing. It does not change the default model, contacts no
  host, and opens the new provider's card. Afterwards the provider is an ordinary custom provider:
  every field can be edited, models can be fetched from the endpoint, and metadata transfer works as
  above.
- **Boundaries.** The Local Host's provider service validates the endpoint, format, model IDs (at
  most 10,000) and metadata again; renderer input is never trusted. No catalog copy, import history
  or cache is kept.

## Acceptance

1. A user can select a local Orvlet JSON or models.dev `api.json` file from a provider card and see
   an exact ID-based diff before any write.
2. Apply changes only supported, differing metadata for known model IDs of the selected provider;
   unmatched IDs, unsupported modalities, provider settings, and credentials are untouched.
3. A concurrent revision or membership change rejects the entire batch; successful application is
   persisted in one transaction and remains after the provider settings view reloads.
4. Export from a provider card creates importable versioned Orvlet JSON containing the supported
   metadata and no endpoint or credential fields.
5. No request to models.dev or another host occurs during import, export, startup, or refresh.
6. From **Add provider**, a user can choose a models.dev `api.json` file, see every provider record
   it contains (with search and unavailable records explained), and add one as a provider whose
   endpoint, API format, models and metadata follow the mapping above, with no credential.
7. The new provider is written in one update, survives a restart, and an invalid renderer request
   (bad endpoint, unknown format, repeated or excess model IDs, bad metadata, control or
   bidirectional formatting characters in the name or a model ID) writes nothing.
8. No request to models.dev, to the record's endpoint or to any other host occurs while choosing,
   listing or adding.

Targeted parser, provider-service persistence, and rendered Settings tests cover these conditions;
`scripts/verify-provider-catalog-file-row159.mjs` runs conditions 6 to 8 in the source-built app
with a real models.dev file. Besides the loopback record it adds one record per mapping from the
same file (Anthropic Messages, OpenAI Responses and OpenAI-compatible packages, remote endpoints, a
record without an endpoint and an unknown package) and checks each stored provider; remote
endpoints are never contacted. Test model runs against a real local llama.cpp server with a small
model (OpenAI Chat Completions for the loopback record; Anthropic Messages and OpenAI Responses
after the user enters the local endpoint in the provider card), behind a pass-through recorder that
confirms no credential header was sent. A second file with U+202E, NUL and BEL in a name and a model
ID must list those records as unavailable and write nothing. The file is chosen through the app's own path (renderer →
`IPlatformService.selectFile` → Main's `dialog.showOpenDialog` → Local Host file service); only the
panel's answer is supplied by the script, because driving the macOS panel needs an Accessibility
grant. Network evidence for condition 8 comes from three independent sources over the whole run
(pre-start, Main, Local Host, renderer, GPU and network service, agents, plus an idle period after
the work): `nettop` on every non-loopback interface, including each open flow's effective PID, so a flow a
system daemon has open on behalf of an app process at a one-second sample is attributed to it;
mDNSResponder's client log for DNS; and the app's own outbound connection audit log
(`networkAuditLog: true`, `specs/offline-mode.md`), which must have no entry except a
send-nothing control the script triggers at the end with Work offline on.

## BYOK GLM-5.x and GLM-5.4 model rules, stream compatibility, and API error handling

These rules apply strictly to user-configured BYOK providers and local endpoints. Orvlet never adds
cloud account sync, coding-plan quotas, attribution headers, telemetry, or automatic provider
selection.

### Built-in GLM-5.x and GLM-5.4 capability and option rules

`config/provider/orvlet-builtin.json` declares model-ID capability and request-mapping rules in
specificity order for user-added GLM-5 family models:

- **`.*glm-5.*` (base rule):** `contextWindow: 200000`, `maxOutputTokens.max: 64000`,
  `supportsImage: false`, `supportsVideo: false`, `reasoningLevel.values: ["disabled", "enabled"]`
  (`.*glm-5v-turbo.*` overrides to `supportsImage: true`, `supportsVideo: true`,
  `maxOutputTokens.max: 131072`).
- **`.*glm-5\.2.*`:** `contextWindow: 1000000`, `maxOutputTokens.max: 128000`,
  `reasoningLevel.values: ["disabled", "high", "max"]`.
- **`.*glm-5\.3.*`:** `contextWindow: 1000000`, `maxOutputTokens.max: 128000`,
  `reasoningLevel.values: ["low", "high", "max"]`; `.*glm-5\.3-flash.*` enables
  `supportsImage: true`, `supportsVideo: true`, `supportsPdf: true`.
- **`.*glm-5\.4.*`:** `contextWindow: 1000000`, `maxOutputTokens.max: 128000`,
  `supportsImage: true`, `supportsVideo: false`, `supportsPdf: true`,
  `supportsJsonSchemaOutput: true`, `reasoningLevel.values: ["low", "high", "max"]`.

Protocol option mappings:

- **Anthropic Messages:** base `.*glm-5.*` emits `{"thinking": {"type": "enabled" | "disabled"}}`;
  `.*glm-5\.2.*` emits `{"thinking": {"type": "disabled"}}` for `disabled` and
  `{"thinking": {"type": "enabled"}, "output_config": {"effort": reasoningLevel}}` for `high` and
  `max`; `.*glm-5\.3.*` and `.*glm-5\.4.*` emit
  `{"thinking": {"type": "enabled"}, "output_config": {"effort": reasoningLevel}}`.
- **OpenAI Chat Completions:** `.*glm-5.*` emits `thinking.type`, `enable_thinking`,
  `reasoning_effort`, and `reasoning.effort` according to the active reasoning level (`disabled`
  maps to `"disabled"` / `false` / `"none"`, `enabled` maps to `"enabled"` / `true` / `"high"`,
  and explicit effort levels pass through). Non-GLM models keep the neutral protocol mapping.
- **Opt-in preserved thinking (`preservedThinking` / `clear_thinking: false`):** off by default
  (absent in `orvlet-builtin.json`). When a user explicitly enables `properties.preservedThinking`
  on an OpenAI-compatible model (or selects a preserved reasoning value in a custom option map),
  outgoing requests whose body already has `thinking.type === "enabled"` receive
  `thinking.clear_thinking: false` so multi-turn tool loops preserve reasoning across steps. When
  thinking is disabled, when `preservedThinking` is off, or on non-GLM / non-OpenAI-compatible
  providers, `clear_thinking` is never emitted.

### Anthropic built-in tool stream compatibility and multi-round replay

Some Anthropic-compatible endpoints execute built-in tools server-side (such as `analyze_image` and
`webReader`) inside a single assistant response, emitting either legacy unknown `server_tool_use` +
bare `tool_result` blocks or native `mcp_tool_use` + `mcp_tool_result` blocks alongside duplicated
markdown renderings (`**🌐 …` call headers and `**Output:**` result summaries).

- **Adapter boundary (`provider-builtin-tool-compat` + `anthropic-stream-compat.ts`):**
  - Unknown `server_tool_use` blocks (outside the AI SDK's built-in server tool allowlist) are
    rewritten to `mcp_tool_use` with `server_name: "orvlet-provider-builtin"`; paired bare
    `tool_result` blocks are rewritten to `mcp_tool_result`.
  - Upstream `mcp_tool_use` blocks missing `server_name` are patched with
    `"orvlet-provider-builtin"`. Unpaired `mcp_tool_result` blocks are dropped across start, delta,
    and stop frames; unpaired bare `tool_result` blocks continue to be dropped by
    `anthropic-stream-compat.ts`.
  - Duplicate markdown renderings are stripped only after structural confirmation: call headers
    starting with `**🌐` only when immediately followed by a server tool call; legacy result copies
    starting with `**` only when immediately between a server tool call and its paired
    `tool_result`; new-format summaries starting with `**Output:**` only when immediately after a
    paired `mcp_tool_result` and followed by `**<toolName>_result_summary:**`. Unconfirmed buffered
    frames are flushed intact on non-matching blocks and at stream end.
  - Non-streaming JSON responses apply the same block normalization before unsigned-thinking
    filtering.
- **Core runtime and hydration (`provider-tool-rounds`):**
  - During streaming, each `providerExecuted` tool call splits the accumulated current-round
    reasoning and text into a `ProviderToolRound` keyed by the persisted `assistantMessageId`,
    persists that round's content in stream order, and emits tool card lifecycle events
    (`ToolCallScheduled` → `ToolCallStarted` → `ToolCallResult` with `metadata.providerExecuted:
    true`). Unfinished server-side calls are settled as interrupted error results on stream end,
    failure, or cancellation so no dangling tool call or card remains.
  - Live commit and cold-resume hydration split multi-round assistant responses by `blockIndex` into
    matching `assistant` + `tool` entry pairs, stamp every assistant entry produced from the same
    persisted message with `compactGroupKey = messageId` so compaction round boundaries match
    database message boundaries, and omit `tokens` on multi-round assistant entries because
    aggregate server usage across internal rounds must not anchor context-window estimation.

### BYOK API business error hardening

- **Code shape validation (`isProviderCodeShaped`):** provider error codes extracted from JSON
  bodies, finish chunks, or wrapped business errors must match `/^[A-Za-z0-9_.:-]{1,64}$/`. Prose
  or multi-line script payloads in `code` fields (such as HTTP 499 proxy responses) are ignored as
  business codes so classification falls back cleanly to HTTP status handling.
- **Bracketed 4-digit SSE error prefix:** `provider-finish-business-error.ts` extracts a leading
  4-digit code only when the message matches `BRACKETED_BUSINESS_CODE_PATTERN`
  (`/^\[(\d{4})\](?=\[)/`, for example `[1302][...][request_id]`), preventing ordinary prose or
  non-4-digit brackets from being treated as business codes.
- **Documented BYOK 4-digit API error codes:**
  - `1261` → `ModelContextExceeded` (`context_exceeded`, non-retryable, triggers Reactive Compact).
  - `1234` → retryable `network_error` (`ModelRequestFailed`).
  - `1120`, `1230`, `2007` → retryable `server_error` (`ModelRequestFailed`).
  - `1302`, `1303`, `1305` → retryable `rate_limited` (`ModelRateLimited`).
  - `1312` → retryable `provider_overloaded` (`ModelRequestFailed`).
  - `1304`, `2056` → terminal `rate_limited` (`ModelRateLimited`, `retryable: false`).
  - `1113` → terminal business failure (`ModelRequestFailed`, `unknown`, `retryable: false`).
  - Hosted cloud-account plan codes (`3002`..`3010`) are intentionally excluded and stay unmapped.
