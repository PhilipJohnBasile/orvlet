# Model request controls and availability per provider surface

Ledger row 1501 ("Model-specific capability and lifecycle controls"). Owner: the existing
user-selected provider metadata (`properties` of a provider × model configuration) and the CLI
model adapter that builds each request. No vendor catalog, live lookup or forced update is added;
every fact comes from the user's own model settings or from the provider's answer to a real request.

## Goal

For each model of each configured provider, Orvlet knows which request controls that model
accepts there (reasoning level, speed, answer length, reasoning summary, image detail, custom
tools) and what the user knows about its availability on that surface (planned, preview, current,
deprecated, retired, restricted access). Requests send only what the provider format and the model
accept; everything else is shown as not sent. When a provider refuses a model or a setting for the
account, the error says exactly that and Orvlet neither retries on another tier nor switches
models. A retirement recorded for one surface (for example the ChatGPT app) never retires, hides,
disables or deletes the same model id on another surface (an API provider or a model on this Mac).

## Surfaces

Every configured provider has one surface, derived from its configuration, never from a model or
family name:

| Surface | Provider |
| --- | --- |
| `local` | Base URL on this Mac or the local network (the rule of `isLocalNetworkProviderBaseUrl`: loopback, private, CGNAT, link-local, unique-local, `.local`), and the Orvlet Engine placeholder endpoint. |
| `cloud-marketplace` | AWS or Google ADC credential source (Bedrock, Vertex AI), or an Azure endpoint (`*.openai.azure.com`, `*.services.ai.azure.com`, `*.cognitiveservices.azure.com`). |
| `api` | Every other cloud endpoint (a vendor API or an OpenAI-compatible cloud service). |
| `chatgpt` | The ChatGPT product. No configured provider has this surface today (the ChatGPT plan provider in `specs/chatgpt-plan-provider-v153.md` is not wired into requests), so a `chatgpt` record is information only. |

`resolveProviderSurface` in `@orvlet/provider` (`config/model-lifecycle.ts`) is the only
implementation; the model adapter, the provider settings and the model picker use it.

## Data

Two optional model properties, saved like the price and the fallback list (personal values of
the provider × model; a later layer replaces the whole value; absent means nothing declared). The
bundled release declares neither: Orvlet ships no vendor capability or lifecycle data.

`properties.requestControls`:

| Field | Meaning when present |
| --- | --- |
| `serviceTiers` | Speeds this model offers on this provider (`priority`, `default`, `flex`, `ultrafast`). A chosen speed outside the list is not sent. |
| `verbosity` | `false`: the model does not accept an answer length; it is not sent. |
| `reasoningSummary` | `false`: no reasoning summary is sent. |
| `imageDetail` | Image detail values the model accepts (`auto`, `low`, `high`, `original`). A chosen value outside the list is not sent. |
| `customTools` | `true`: on the Responses API, ApplyPatch is sent as a custom tool whose plain-text input follows a Lark grammar of the patch format ("Tools on the wire"). `false` or absent: a JSON function tool. |
| `nativeTools` | Native tool items the model accepts on this provider: `apply_patch`, `shell` (OpenAI Responses API only). Absent or empty: none ("Tools on the wire"). |

The reasoning level ("effort") stays where it is: the model's `optionSpecs.reasoningLevel` values
and option map (`specs/provider-neutral-models.md`). The summary below lists the offered levels and
each request report shows the fields the map wrote.

`properties.lifecycle`: up to 8 records, at most one per surface:

```
{ surface: "api" | "cloud-marketplace" | "chatgpt" | "local",
  stage: "planned" | "preview" | "current" | "deprecated" | "retired",
  date?: "YYYY-MM-DD",       // the stage's date: availability, or the shutdown for deprecated/retired
  restricted?: true,          // access needs an entitlement the account may not have
  source?: "https://…",       // where the user read it
  note?: string,              // up to 500 characters
  accessEnds?: "YYYY-MM-DD" } // the day trial, credit, promotion or partnership access ends
```

Records are the user's reading of dated official notices; Orvlet ships none and infers nothing from a
model or family name or a price. Surfaces keep product subscriptions (`chatgpt`), API routes
(`api`), cloud marketplaces (`cloud-marketplace`) and local weights (`local`) apart.

## Resolution

`resolveModelLifecycle({ records, surface, today })` returns the record of the provider's surface
(`current`) and every other record (`elsewhere`):

- A `deprecated` record whose date is today or earlier resolves to `retired` ("Retired since
  <date>"); a later date is "Shuts down <date>".
- Records of other surfaces never change the provider's model. They are listed as "Elsewhere:
  retired in the ChatGPT app on 2026-02-13" so the user sees that the record exists and does not
  apply.
- A local model is affected only by a `local` record the user added to that model.
- A record with `accessEnds` on or before today has ended access: its badge is "Access ended <date>"
  whatever its stage, and the description says it is not available on that surface for this
  account; before that day the description says when it ends. Expired credits or partnership
  access therefore never read as available. Like every record this is information: the request is
  still sent, and a provider refusal is relabeled below (the access-denied message names the ended
  access).

Effects of the current record are informational: a badge on the model row in Settings and in the
model picker ("Preview", "Planned", "Shuts down Nov 1, 2026", "Retired", "Restricted access",
"Access ended Sep 30, 2026"),
and the explanation in the model editor. A record never blocks a request, disables, hides,
renames or deletes a model: the provider's answer is authoritative, so a wrong record cannot make
a working model unusable and a retired model's failure is still reported truthfully below.

## Request mapping

`mapProviderRequestOptions` (`specs/cloud-provider-credentials.md`, "Request options") takes the
model's `requestControls` and model id. For each chosen option:

1. The API format decides first (unchanged table, plus Image detail below).
2. Then the model's declaration: a speed outside `serviceTiers`, an answer length with
   `verbosity: false`, a reasoning summary with `reasoningSummary: false` or an image detail
   outside `imageDetail` is not sent, with the note "Not sent: <model> does not offer <Fast>
   speed on this provider (model settings)." (or "… does not accept an answer length …", "… a
   reasoning summary …", "… <High> image detail …").

The per-task speed (`specs/session-fast-mode.md`) goes through the same mapping, so a task
override the model does not offer is not sent either. The composer's speed menu lists every speed;
one the API format, the model's declaration or a provider on this Mac would not send is shown
disabled with its reason ("Priority (not offered by this model)", "Economy (not on this provider's
API)", "Standard (not a speed of a model on this Mac)").

### Speeds on this Mac

A speed (service tier) is a cloud provider's processing tier. On the `local` surface Orvlet never
sends one, with the note "Not sent: Fast speed is a cloud provider's processing tier, and this
provider runs on this Mac or the local network; its speed is this computer's. …", unless the
model's declaration lists that speed (an endpoint on this Mac that forwards to a cloud provider).
Ultrafast is never sent to the `local` surface, declared or not.

### Aliases

The chosen speed is written verbatim (`priority`, `default`, `flex`, `ultrafast`; Anthropic's
documented `auto`/`standard_only` mapping is unchanged). Orvlet ships no rewriting of legacy tier
names: none could be confirmed from current official evidence, and a guessed alias could bill a
different tier. The runtime logs ignored options once
per provider and model (`event: "model.request_options.ignored"`, option names only).

## Tools on the wire

`resolveModelToolWire` in `@orvlet/provider` (`config/model-tool-wire.ts`) decides, from the API
format and the model's declaration only, how ApplyPatch and Bash travel:

| Declaration | OpenAI Responses API | Every other API format |
| --- | --- | --- |
| none | JSON function tools | JSON function tools |
| `nativeTools: ["apply_patch"]` | ApplyPatch as the native `{type: "apply_patch"}` tool | function tool; "Not sent: <API> has no native apply_patch tool; ApplyPatch is sent as a JSON function tool." |
| `nativeTools: ["shell"]` | Bash as the native `{type: "shell"}` tool (local execution; no hosted container) | function tool; the same kind of note |
| `customTools: true` | ApplyPatch as `{type: "custom", name: "ApplyPatch", format: {type: "grammar", syntax: "lark", definition}}` | function tool; "Not sent: <API> has no grammar (custom) tools; …" |

Native `apply_patch` wins over the grammar form when both are declared (note "Not used: the grammar
form of ApplyPatch, …"). Only those two tools change; every other tool stays a function tool.

The model adapter (`native-tool-wire.ts`) keeps Core unaware of these forms:

- **Inbound.** An `apply_patch_call` becomes an ApplyPatch call with the same call id: its
  `operation` (`create_file`, `update_file`, `delete_file`, a path relative to the working folder
  and a V4A diff) is written as a one-file patch (`*** Add File:` with `+` lines, `*** Update File:`
  with the hunks, `*** Delete File:`). A `shell_call` becomes a Bash call with the same id whose
  command is the call's commands, one per line, run one after another in the task's working folder;
  `timeout_ms` becomes Bash's timeout (at most 600000). A `custom_tool_call` of ApplyPatch becomes
  an ApplyPatch call whose `patch_text` is the plain-text input. An operation Orvlet cannot read
  becomes an empty patch, which ApplyPatch refuses with its own message. One operation is always
  one file section: a path with a control character (a newline or carriage return would start
  another patch line), or an `update_file` diff with a line that reads as a patch header after the
  parser's line normalization (`*** Begin Patch`, `*** End Patch`, `*** Add/Update/Delete File:`,
  `*** Move to:`; only `*** End of File` is allowed), is such an unreadable operation. It is never
  expanded into extra sections (for example a second file deleted by an injected header). A
  `create_file` diff cannot inject headers because each of its lines is written with `+`. The wire's streamed input
  deltas of these calls are dropped (they are the wire's JSON, not the tool's input); the final call
  goes through the stream's tool-call assembler, so a duplicated output item yields one call.
- **Execution.** ApplyPatch and Bash run exactly as for function calls: the same approvals and
  permission rules, the same working folder and workspace identity, cancellation and the
  "only offered tools run" gate. Nothing is executed by the provider and no call is retried.
- **History.** A replayed ApplyPatch call whose patch is one file without a move is sent as
  `apply_patch_call` (`call_id` = the call id, the operation read back from the patch) and its result
  as `apply_patch_call_output` (`status` `completed`, or `failed` for an error result, and the result
  text). A replayed Bash call is sent as `shell_call` (`commands: [command]`, `timeout_ms`) and its
  result as `shell_call_output` with one entry: `stdout` is the result text Orvlet shows models for
  Bash (stdout followed by stderr and notes), `stderr` is empty, and the outcome is `timeout` when
  the text says the command timed out, otherwise `exit` with the code of its leading "Exit code N"
  line (1 for another error result, 0 otherwise). A multi-file or moving patch has no single native
  operation and stays a function call with its function output. Under the grammar form a replayed
  ApplyPatch call is a `custom_tool_call` with the patch text and its result a
  `custom_tool_call_output`.
- **Forced tool.** A forced tool choice of ApplyPatch or Bash names the native tool.

The grammar is written for Orvlet from the patch format of
`specs/patch-and-structural-edit-tools.md`. It is checked with the `lark` parser and with
`llguidance`, the constrained-decoding library whose Lark dialect custom grammar tools use, which
accept the format's examples and refuse malformed patches.

The request report (`requestControls.tools`) lists each tool sent in a native or grammar form
("Sent: ApplyPatch as a native apply_patch tool"), and declared forms the API cannot carry appear
under not sent.

## Limits

Context window, maximum output tokens and the input budget stay separate: the model's
`contextWindow` and its `maxOutputTokens` option are configured independently, the output budget of
a request is the model's maximum (capped by what remains of the window), and the input budget is
the window minus the output reservation. No request control changes them.

## Image detail

A provider request option `imageDetail` (`auto`, `low`, `high`, `original`; label **Image
detail**: Automatic, Low, High, Original). Responses: written as `detail` on every `input_image`
content part of `input` that has none; Chat Completions: written as `image_url.detail` on every
`image_url` part of `messages` that has none. Every other format: "Not sent: <API> has no image
detail setting." A detail the request already carries is kept. Orvlet does not check which values a
model accepts unless the model declares `imageDetail`; a server that refuses the value answers with
an error that is relabeled below.

## Image generation controls

The v295 case (resolution, aspect, editing and batch options for the selected image endpoint) is
specified in `specs/orvlet-engine-images.md` ("Options of the chosen model", "Output check",
"Failures"): Orvlet's only image endpoint is the Orvlet Engine on this Mac, whose catalog reports
each image model's options from its own files, the Images panel offers only those, every answer's
count and PNG dimensions are checked, and a local refusal is never labeled as an account limit,
preview or retirement. Orvlet has no cloud image-generation provider, so it makes no claim about a
cloud or ChatGPT image product.

## Applied and ignored settings

- **Model editor** (Settings → Model settings → a provider → a model → **Advanced settings** → **Request
  controls and availability**): the declaration editor (speeds, answer length, reasoning summary,
  ApplyPatch as a grammar tool, **Native tools (Responses API)**: apply_patch, shell, image detail
  values), the availability records (with **Trial, credit or partnership access ends**), **Check
  this provider's model list now**, and **On this provider**, one line per control computed with the
  same mapping as requests from the provider's saved options and the edited declaration:
  "Sent: service_tier = priority", "Not sent: …", "Not chosen on this provider", **Tools on the
  wire** (how ApplyPatch and Bash travel, with any note), and the offered reasoning levels.
- **Availability check.** The button asks the provider for its model list (the same request as
  **Fetch models**, through the Host, with the saved credential) only when pressed, and shows
  "Listed by this provider on <date>. A listing is not an entitlement: …" or "Not in this
  provider's model list on <date>. Some providers list only part of what an account can use;
  nothing was changed." It never edits records, the model or its settings, and nothing is
  checked automatically.
- **Provider card**: the existing "Not sent" notes for the API format (unchanged).
- **Each request**: the last model request record (`specs/request-inspector.md`) carries
  `requestControls`, derived at the request options layer of the actual request: the reasoning
  level and the effort fields present in the body after the model's option map
  (`reasoning.effort`, `reasoning_effort`, `reasoning.summary`, `thinking.type`,
  `thinking.budget_tokens`, `output_config.effort`, `chat_template_kwargs.enable_thinking`),
  `applied` (path and value Orvlet wrote), `kept` (the body already had a value from the model's
  rules, which wins), `skipped` (the condition was not met, for example a reasoning summary on a
  request without reasoning, or image detail on a request without images) and `notSent` (the
  notes above). The **Last model request** dialog shows them under **Request settings**.

## Entitlement, retirement and refused settings

A response layer in the model adapter (`provider-entitlement-failure.ts`, directly above the
Ollama Cloud layer) reads at most 64 KiB of a non-OK JSON response and relabels only refusals the
provider itself identified. It never retries, never sends a request of its own and leaves every
other response unread:

| Code | When | Message (provider's message quoted, up to 300 characters) |
| --- | --- | --- |
| `orvlet_service_tier_denied` | 400/403/422 naming `service_tier` (or `serviceTier`) when the request sent one, as a 403 or with access wording (not available for the organization/account/project/plan, no access, not entitled, upgrade) | "This provider refused the speed Fast (service_tier "priority") for model "m" on this account: … Orvlet did not retry with another speed. Choose another speed for this task or provider, or remove it from this model's offered speeds." |
| `orvlet_request_control_unsupported` | 400/403/422 naming a control the request sent: `service_tier`, `text.verbosity`/`verbosity`, `reasoning.summary`, image `detail`, or (OpenAI formats only) `reasoning.effort`/`reasoning_effort` | "This provider refused the answer length (text.verbosity "low") for model "m": … Orvlet did not retry without it. …" naming the model setting that avoids it. |
| `orvlet_model_retired` | Cloud surfaces only: 400/404/410 whose message says the model is deprecated, retired, decommissioned, discontinued, shut down, sunset or no longer available | "This provider says model "m" is no longer available: … [Your settings record it as retired on the API since <date>.] Orvlet did not retry or switch models. This applies to this provider only; other providers and models on this Mac are unchanged." |
| `orvlet_model_access_denied` | Cloud surfaces only: 403/404 with `model_not_found`, `not_found_error` naming a model, `permission_error`, or access wording (no access to the model, not allowed, organization must be verified, not available on the plan) | "This provider refused model "m" for this account: … Orvlet did not retry or switch models. Check the model id and that this account can use it, or choose another model." |

- 401 is never relabeled (the key itself was refused). A local server's "model not found" is not a
  retirement or an entitlement: on the `local` surface only refused controls are relabeled.
- Anthropic thinking and effort rejections keep their own handling
  (`specs/anthropic-5x-compatibility.md`); effort is relabeled only for OpenAI formats.
- The codes are terminal (`failure-provider-business-codes.ts`): not retried, never a model
  fallback reason (`specs/provider-neutral-models.md`, "Model fallback"), and the request is sent
  once with the chosen tier. Orvlet never retries on a paid tier.

## Verification

- `tests/model-capability-lifecycle-row1501.test.ts`: surfaces, lifecycle
  resolution (a ChatGPT retirement does not apply to API or local providers; deprecated dates),
  mapping with model declarations across API formats and models, image detail patching, the
  schema, the overlay/manual-config round trip, and a builtin model-id rule carrying records to an
  API provider and a provider on this Mac through the real resolver and registry (both models stay
  listed, enabled and selectable; neither is badged retired).
- `apps/orvlet-cli/packages/adapters/test/model-request-controls-row1501.test.ts`: the real model
  adapter with an in-process recording transport in place of the network (cloud and loopback
  endpoints, nothing is sent): two models of one provider and one model across formats send
  different fields; the task speed override is not sent to a model that does not offer it; the last
  model request record carries the applied, kept, skipped and not-sent settings; entitlement, tier,
  control and retirement refusals become the codes above with one request, no retry (with four
  attempts allowed) and no fallback eligibility; a local 404 and a 401 are not relabeled.
- `packages/ui/test/modelRequestControlsRow1501.test.tsx`: the editor draft saved through the real
  provider runtime and personal file, read back after a restart with unrelated personal values
  kept, invalid records rejected, the **On this provider** lines, the
  model row and picker badges, the composer's task speeds and the **Request settings** section.

- `tests/model-lifecycle-fixtures-row1501.test.ts`: current, restricted, planned, retired and
  access-ended fixtures per surface; speeds on this Mac; independent controls; the tool wire plan;
  the new schema fields.
- `apps/orvlet-cli/packages/adapters/test/native-tool-wire-row1501.test.ts`: the real adapter with a
  recording transport: native and grammar tools on the Responses wire, inbound projection with a
  duplicated item, replayed native and custom items, other formats, a refused native tool.
- `packages/ui/test/modelToolWireRow1501.test.tsx`: native tools and access end dates saved through
  the real provider runtime, the tool line, the availability check and the request report.
- Acceptance fixtures (receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1501/`):
  `tests/fixtures/native-tool-wire-agent.row1501.ts` (real protocol agent, scripted Responses
  server), `tests/fixtures/model-controls-real-engine.row1501.ts` (real Orvlet Engine and a small
  local model) and `tests/fixtures/model-controls-electron.row1501.mjs` (the desktop app).

Not covered: a real cloud provider's entitlement, tier and retirement responses and its native
`apply_patch`/`shell`/grammar tool items (they need the owner's cloud accounts, with and without the
entitlement), and the packaged app.
