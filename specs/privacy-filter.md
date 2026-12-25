# Privacy filter

## Goal

Before a model request leaves this Mac for a cloud provider, Orvlet can replace secrets, personal
data and terms the user names with stable placeholders, and put the real values back into the
model's answer and tool calls on the way in. The provider sees `[EMAIL_1]`, the user and the tools
see `ana@example.com`. It is opt-in per provider and off by default.

Reference: Osaurus "Privacy filter" (deterministic detectors, `[CATEGORY_N]` placeholders, a
streaming unscrubber). No code was copied; the design here is Orvlet's own.

## Which requests

- The filter belongs to a provider: `api.privacyFilter` in the provider configuration (see
  "Configuration"). It is **off** unless the user turns it on for that provider.
- It applies only when the provider's endpoint is **not** on this Mac or the local network
  (`isLocalNetworkProviderBaseUrl` is false, `specs/provider-neutral-models.md`, "Local
  providers"). Loopback, LAN, Tailscale and `.local` providers, the Orvlet Engine and Apple
  Foundation Models are never filtered: their requests do not leave the Mac or the user's network.
- **Locality override.** A provider on the local network that forwards to a cloud service (a LAN
  gateway or proxy) can say so with `api.privacyFilter.endpointLocality: "remote"`; the filter then
  treats it as a cloud endpoint. The provider card shows this as "Requests to this endpoint leave
  this Mac (for example a gateway to a cloud service)". It changes nothing else: the key is still
  optional for such an endpoint and timeouts keep the local defaults. This is also how a fake cloud
  provider on `127.0.0.1` is configured in tests and in the manual check below.
- `resolvePrivacyFilterPolicy(providerConfig)` in `@orvlet/provider` is the single decision used by
  the runtime and the settings UI.

## Configuration

`api.privacyFilter` (optional; configurations without it parse unchanged and mean off):

| Field | Meaning |
|---|---|
| `enabled` | `true` turns the filter on for this provider. |
| `regions` | Regional presets (row 2588): `us`, `eu`, `uk`, `ca`, `au`, `in`, `br`, `jp`. Each turns on its region's identifier formats plus the generic secret, e-mail, phone, card and IP groups. Used only when `categories` is absent. |
| `categories` | Built-in categories to detect. Absent means the region presets when present, otherwise all of them. Picking one by hand is a custom selection and clears `regions`. |
| `terms` | User-defined terms (for example client names): at most 200, each 2–200 characters. |
| `endpointLocality` | `"remote"` treats a local-network endpoint as a cloud endpoint (see above). |
| `neural` | Optional local neural lane: `{ enabled, checkpoint, engineProviderId?, categories?, minScore?, requireDetection? }` (see "Neural detection"). |

Terms are stored in the provider configuration file on this Mac (like other provider settings);
they are never sent anywhere. Restore recommended configuration removes the field with the other
personal values.

## Detection (`@orvlet/shared/privacy-filter`)

Deterministic and local; no model is involved (the optional neural lane below is separate and off
by default). Each category is tuned for precision on
code-heavy text, because a false positive changes the code the model sees.

| Category | Placeholder | Rule |
|---|---|---|
| `secret` | `SECRET` | The token shapes shared with the approval reviewer and the request inspector (private key blocks, `Bearer`/`Basic`/`Token` credentials, `sk-`/`pk-`/`rk-` keys, GitHub, Slack, AWS access key ids, Google API keys, JWTs, GitLab/Hugging Face/npm/PyPI/DigitalOcean/Shopify/Square tokens), the password of `scheme://user:password@host`, and the value of `.env`-style and JSON/YAML assignments whose name says it is a secret (`API_KEY=…`, `"client_secret": "…"`, `password: …`). Only the value is replaced; the name stays so the model still understands the code. Values that are obviously not secrets (empty, `${VAR}`, `<placeholder>`, `changeme`, `xxx…`, `true`/`false`/`null`) are left alone. |
| `email` | `EMAIL` | `local@domain.tld` with an alphabetic top-level domain of 2–24 letters. Package specifiers such as `react@18.2.0` or `@scope/pkg` do not match. |
| `phone` | `PHONE` | Formatted numbers only: `+` and 8–15 digits with separators, or North American `(555) 123-4567`, `555-123-4567`, `555.123.4567`. Bare digit runs (timestamps, ids) never match. |
| `card` | `CARD` | 13–19 digits, optionally in groups separated by single spaces or dashes, with a known issuer prefix (Visa, Mastercard, American Express, Discover, JCB, Diners Club, UnionPay) and a valid Luhn checksum. |
| `iban` | `IBAN` | A country code, two check digits and the account part, optionally in groups of four, with the country's registered length and a valid ISO 7064 mod-97 checksum. |
| `ssn` | `SSN` | US social security numbers written `AAA-GG-SSSS`, excluding area 000, 666 and 900–999, group 00 and serial 0000. |
| `ip` | `IP` | IPv4 addresses with four decimal octets (0–255, no leading zeros), not part of a longer dotted number (`1.2.3.4.5`) and not preceded by `v` (version strings); the addresses 0.0.0.0, 127.0.0.1 and 255.255.255.255 and the documentation's own examples are left alone because they identify nobody. Full and compressed IPv6 addresses with at least three groups and a `::` or eight groups; `::1` is left alone. |
| `term` | `TERM` | Each user-defined term, case-insensitively, as a whole word (not inside a longer word). |

- A span detected by two rules keeps the earlier, longer one. Existing placeholders are never
  detected again.

### Regional presets (row 2588)

`packages/shared/src/privacy-filter/regions.ts` defines eight presets — United States, European
Union, United Kingdom, Canada, Australia, India, Brazil and Japan — and the groups each turns on.
The regional formats are checked by their own checksums, so a look-alike is not masked:

| Category | Rule |
|---|---|
| `uk_nino` | UK National Insurance number: two allowed prefix letters, six digits and suffix A–D, with or without spaces; the excluded prefixes (BG, GB, NK, KN, TN, NT, ZZ) and letters (D, F, I, Q, U, V) are refused. |
| `uk_nhs` | UK NHS number: 10 digits, optionally written 3-3-4, whose last digit is the modulus-11 check digit; it must be labelled "NHS" because 3-3-4 is also an invalid phone shape. |
| `ca_sin` | Canadian Social Insurance Number: 9 digits, optionally 3-3-3, with a valid Luhn check; an unformatted run needs the label "SIN" or "social insurance". |
| `au_tfn` | Australian Tax File Number: 8 or 9 digits, optionally 3-3-2/3, with the ATO weighted modulus-11 check; an unformatted run needs the label "TFN" or "tax file". |
| `in_aadhaar` | Indian Aadhaar: 12 digits starting 2–9, written 4-4-4, with the Verhoeff check; an unformatted run needs the label "Aadhaar", "Aadhar" or "UIDAI". |
| `in_pan` | Indian PAN: five capital letters (the fourth is an entity type), four digits and a letter. |
| `br_cpf` | Brazilian CPF: 11 digits, optionally 000.000.000-00, with both modulus-11 check digits; an unformatted run needs the label "CPF". |
| `jp_mynumber` | Japanese My Number: 12 digits, optionally 4-4-4, with the weighted modulus-11 check; an unformatted run needs the label "My number". |

Unformatted digit runs are never masked without their label, so a commit hash, timestamp, order
number or source id passes through. Settings → Models → provider → Privacy filter shows a **Regions**
picker; each chosen preset shows the groups it masks and its sample lines already replaced before
anything is sent. Choosing a category in the list below switches to a custom selection and clears
the presets; **Every built-in format** clears both.
- **Measured precision.** `apps/orvlet-cli/packages/adapters/test/privacy-filter-corpus.test.ts`
  runs the detectors over a code-heavy corpus (git hashes, SHA-256 digests, UUIDs, base64 blobs,
  version numbers, timestamps, semver ranges, CSS colors, package specifiers, file paths, lock
  files, type annotations, env references, C++ scopes, slices, MAC addresses, prose about tokens and
  lines from this repository that earlier detector versions flagged) and a positives corpus, and
  prints the false-positive and recall figures. The test fails when a negative is flagged. The
  figures from the last run are recorded under "Verification".
- **Not detected** by the deterministic detectors (known limits): names and addresses in free text
  (use terms or the neural lane), secrets without a
  known shape or a telling name (a random string assigned to `x`), numbers written in words,
  personal data inside images, PDFs, audio or video (binary attachments are sent unchanged).

## Neural detection (optional, local)

An optional second lane finds what has no recognisable shape: names of people, places and
addresses, organizations and other ID numbers. It is **off** unless the user turns it on for the
provider (Settings → Models → provider → Privacy filter → "Also detect names, places and other
identifiers with a local model") and names the folder of a reviewed token-classification checkpoint.

- **Model.** A BERT token classifier (`BertForTokenClassification`, one `model.safetensors`, a data-only
  WordPiece `tokenizer.json`) run by the Orvlet Engine on this Mac (`POST /v1/encoder/predict`, task
  `token-classify`, `specs/orvlet-engine-bert-tasks.md`). Qualified checkpoint:
  `gravitee-io/bert-small-pii-detection` revision `f8c27a85c51c0168f07b9dcf00265bf0a4097939`
  (Apache-2.0, 4 layers, hidden size 512, 114 MB, English), downloaded by the user into
  `~/.orvlet/models/gravitee-io--bert-small-pii-detection`; Orvlet downloads nothing.
- **Categories** (`PRIVACY_FILTER_NEURAL_CATEGORIES`): `person` → `[PERSON_n]`, `location` →
  `[LOCATION_n]`, `organization` → `[ORG_n]`, `id_number` → `[IDNUM_n]` (passport, driver's
  license, ITIN, bank account and license plate entities). Default: person, location and
  organization. Model entity types map to these (`PERSON`/`PER`, `LOCATION`/`LOC`,
  `ORGANIZATION`/`ORG`, `US_PASSPORT`, `US_DRIVER_LICENSE`, `US_ITIN`, `US_BANK_NUMBER`,
  `US_LICENSE_PLATE`); other entity types are ignored because the deterministic detectors own them.
- **Spans.** Each outbound text is cut at white space into pieces of at most 1,000 characters (a
  piece the encoder window refuses is cut in half again; nothing is truncated). The engine returns one
  label per WordPiece token. `bertBasicWords` reproduces BERT's basic tokenizer with exact UTF-16
  offsets (control characters, NUL and U+FFFD dropped, white space, punctuation and CJK ideographs as
  separate words, lower case and accent stripping for uncased checkpoints); every word must be
  exactly its tokens joined or a single `[UNK]`, otherwise alignment fails (no guessed offsets). A
  word takes its first token's label; `B-X`/`I-X` words merge into one span from the first word's start
  to the last word's end. Leading and trailing punctuation words labelled with an entity are dropped from it, and
  entities of the same type separated only by one or two spaces or tabs are one span (the qualified
  checkpoint often tags every word of a name `B-`). A span whose mean word probability is below
  `minScore` (default 0.6, 0.3–0.99) is dropped. An entity cut by a piece boundary becomes two spans.
- **Merge.** Deterministic detections and existing placeholders win; a neural span is used only where
  nothing else matched, and only if its value equals the text at its offsets. Placeholders are minted
  in the same per-task mapping, so a name keeps its placeholder across requests and is restored in
  answers and tool calls like any other value; tool egress applies unchanged.
- **Once per text.** Each distinct outbound text is sent to the classifier once per task; the spans
  are cached in memory with the mapping (16 Mi characters per task).
- **Engine endpoint.** Resolved for each request through the Host, like a model request's credentials
  for the Orvlet Engine provider (`engineProviderId`, default `orvlet-engine`, the id Settings → Local
  models → Orvlet Engine gives the first Orvlet Engine provider); only an Orvlet Engine loopback address
  is accepted. The agent stores no key. The request names the checkpoint as `bert-task:<folder>`; the
  Host answers it for a provider made from the Orvlet Engine template without requiring that selector
  to be one of the provider's chat models (the endpoint is the same engine process for every model).
  Any other provider, or no Orvlet Engine provider, is refused and the lane reports itself unavailable.
  Known limit: a provider with no models is not in the provider registry, so the Orvlet Engine
  provider needs at least one model (the discovery dialog after Add as provider adds them); with none
  the lane reports itself unavailable ("The selected provider or model is unavailable").
- **Failure: don't send (default while the lane is on).** `requireDetection` is `true` unless the
  config says `false`: a provider with the lane on and no `requireDetection` field (including
  configurations saved before this default) fails closed. The policy resolves an absent field to
  `true` when it is read; the stored file is not rewritten and no other field changes. When the
  classifier cannot run (no engine, the checkpoint refused, a timeout of 30 s, an answer that does not
  align), the request is refused before anything is sent to the provider, with the error "Privacy
  filter: names, places and other identifiers could not be checked on this Mac (<reason>), so nothing
  was sent. Start the Orvlet Engine or turn off \"Don't send if names can't be detected\" for this
  provider." The error is not retryable, so the agent does not resend it; the texts are not cached as
  checked, so a later turn tries the classifier again. This applies to every request the filter covers
  for that provider, including side requests such as task titles. The request's `model_complete`
  carries `privacyRedactions.neural: { status: "unavailable", reason }`. The filter executor applies
  the same default: a neural lane passed without `requireDetection: false` fails closed.
- **Failure: deterministic fallback, visibly (explicit opt-out).** With `requireDetection: false`
  (Settings → the provider → Privacy filter → uncheck "Don't send if names can't be detected", shown
  while the lane is on and checked by default), the request is masked by the deterministic detectors
  only and sent; the texts are not cached as checked, so the next request tries them again. The turn's
  shield turns into a warning ("Local name detection did not run (…). Only the built-in detectors
  masked this turn; names, places and organizations may have been sent."), even when nothing was
  redacted. A request is never sent with less masking than the deterministic filter gives. When the
  lane ran the popover says so. Checking the box again clears the field (`null`, back to the default).
- **Not covered:** non-English text is not qualified; the model's own errors (missed or extra names)
  are measured, not prevented; images and binary attachments are not scanned.

### Neural evaluation set

`tests/fixtures/privacy-filter/neural-eval-v1.json` (version 1, written by
`tests/fixtures/privacy-filter/generate-neural-eval-v1.mjs`, deterministic) is the versioned set the lane
is measured on: 170 samples with labelled spans of the four neural categories, in groups `prose`
(synthetic English people, places, organizations and street addresses), `public` (well-known public
people, organizations and places), `unicode-latin` (accented and other Latin-script names and places),
`unicode-cjk` (Chinese, Japanese and Korean, alone and mixed with English), `unicode-rtl` (Arabic and
Hebrew), `overlap` (spans next to e-mail, phone, card, IP and SSN detections, adjacent and nested
entities), `id_number`, `code` (negatives with identifier-only code, and code with a name in a comment
or string), `negative` (prose with no entity) and `long` (over 8,000 characters, spans across piece
boundaries). All private-looking values are synthetic. A new version gets a new file; results name the
version. The real-engine test reports, per category and group: exact precision and recall, false
positives and false negatives before and after the deterministic merge, spans missed entirely and
spurious spans, the gold values left in plaintext in the request the filter executor would send,
milliseconds per KiB and the engine's resident memory (before, peak, after).
`tests/privacy-neural-eval-set.row1493.test.ts` checks the file (offsets, coverage) and that it equals
its generator's output. The figures are measurements, not gates: the qualified checkpoint is English,
so CJK and right-to-left results document the limit.

Verification (regional presets): `packages/shared/test/privacyFilterRegions.row2588.test.ts` (every
preset masks each sample, the checksums accept valid values and refuse wrong check digits, bare runs
need their label, the union is de-duplicated) and
`packages/ui/test/privacyFilterRegions.row2588.test.tsx` (picker, preview, saving and the custom
selection); real app: `tests/fixtures/privacy-regions-real-app.row2588.mjs`.

Verification: `tests/privacy-neural-alignment.test.ts` (alignment against the original tokenizer's
tokens and offsets for Unicode, CJK, emoji, control and zero-width characters, punctuation runs and
long words; BIO spans; thresholds; deterministic precedence; windows; precision and recall),
`apps/orvlet-cli/packages/adapters/test/privacy-filter-neural.test.ts` (executor: masking, once per
text, the opt-out fallback and retry, the engine request, the provider policy and its fail-closed default),
`apps/orvlet-cli/packages/adapters/test/privacy-filter-neural-required.row1493.test.ts` (fail closed:
by default and with `true` nothing reaches the provider, the error, a later turn retries; only `false` keeps the fallback),
`packages/ui/test/privacyNeuralRequired.row1493.test.tsx` (the setting is checked by default, unchecking saves
`requireDetection: false`, an existing lane without the field resolves to fail closed),
`tests/fixtures/privacy-neural-real-app.row1493.mjs` (Electron: the lane with the real engine; then, with
the setting untouched (checked by default, no field saved) and the engine unavailable, no request reaches
the provider and the task shows the error; then the opt-out sends with the built-in detectors and warns), and
`tests/privacy-neural-engine-row1493.test.ts` (real engine and checkpoint: labels and probabilities
against an independent CPU float64 reference, precision and recall on labelled synthetic spans,
including the versioned evaluation set ("Neural evaluation set"), placeholder identity across the requests
of one turn,
latency and engine memory, the real filter executor with placeholder identity, and after the engine stops
the default refusal and the opt-out fallback), `tests/privacy-neural-eval-set.row1493.test.ts`. Results: `docs/parity-workstreams/receipts/ledger-close-20261017/row1493.md`.

## Placeholders and the mapping

- A placeholder is `[` + category prefix + `_` + number + `]`, for example `[EMAIL_1]`. Numbers
  count per prefix and per task, starting at 1. The same original value always gets the same
  placeholder within a task, so the model can refer back to it across turns.
- **Per task.** The mapping belongs to the task: the main session, its subagents and its workflow
  actors share one mapping (a child session is linked to its parent's mapping on its first request).
  A request without a session (none today) gets a mapping of its own.
- **Memory only.** The mapping lives in the agent process's memory. It is never written to disk,
  logs, events, the request inspector, exports or model I/O debug records, and never sent
  anywhere. A restart forgets it; masking the same history again rebuilds equivalent placeholders
  in order of appearance.
- Bounds: 256 tasks (least recently used first out) and 20,000 values per task. A request that
  would need more fails with "Privacy filter: too many distinct values to redact in this task"
  instead of being sent unfiltered.
- A literal text that already looks like a placeholder (`[EMAIL_3]` in the user's own code) is
  kept as it is: its number is reserved so the filter never mints the same placeholder for a real
  value, and it is never replaced on the way back.

## Where it runs

The filter wraps the executor of every model the agent's model adapter creates
(`AiSdkModelAdapter.createModel`, `apps/orvlet-cli/packages/adapters/src/model/privacy-filter-executor.ts`).
Every model request of the agent runtime goes through that adapter, so every path is covered
without per-call wiring:

| Path | How it reaches the adapter |
|---|---|
| Main turns | `runModelTextRequest` → `createRuntimeModel` |
| Subagents | child runtime, same path; linked to the parent task's mapping |
| Workflow actors | child runtime, same path; linked to the parent task's mapping |
| Context compaction (summary requests) | `compact-summary-model-request` with the runtime model |
| Title generation (session and goal titles) | `title-generation-sidecar`, `goal-summary-title` |
| Approval reviewer | `generateWorkspaceText` (`approval-review.ts`) |
| Change review, commit messages and other workspace text | `generateWorkspaceText` |
| Goal verification, project memory extraction, WebFetch processing, WebSearch summaries, ReadSessionContext | `createRuntimeModel` |

The runtime's invocation layer (`runtime-model.ts`) adds the task scope (`privacyFilterScope`:
session id and parent session id) and a report callback to every request; the adapter never looks
up a session itself.

**Not covered:** external coding agents (`specs/external-agents.md`) run their own processes and
talk to their own providers; knowledge-collection embeddings are computed by the Host
(`specs/knowledge-collections.md`). MCP servers, WebFetch and WebSearch HTTP traffic are tool
traffic, not model requests: it is not masked, but restored values are kept out of it (see "Tool
egress"). The provider card says the filter covers "model requests from Orvlet's agent".

### Outbound

Every text the request carries is masked: system and user messages, assistant text and reasoning
text from earlier turns, tool results, the text of file blocks, and every string value inside
earlier tool calls' arguments (object keys stay). Tool definitions, images, video, PDF and other
binary data URLs, and request parameters are sent unchanged. Masking happens before the provider
transport, so the request inspector (`specs/request-inspector.md`) shows exactly what was sent:
placeholders, not values.

Masking is deterministic and cached per task by text, so a long history is not rescanned on every
step and the prompt prefix stays byte-stable for the provider's prompt cache.

### Inbound

Only placeholders the filter minted for this task are replaced; anything else (including a
placeholder the model invents) stays as the model wrote it.

- Text and reasoning deltas are replaced with the original value.
- Tool-input deltas (streamed JSON) are replaced with the JSON-escaped original, so a value with
  quotes, backslashes or newlines (a private key) stays valid JSON. Complete tool calls have every
  string in their arguments unmasked, so an Edit or Write gets the real value; a tool that sends its
  input off this Mac gets the placeholders back before it runs (see "Tool egress").
- **Streaming.** A placeholder can arrive split over several chunks (`[EMA` + `IL_1]`). Each text,
  reasoning and tool-input stream keeps a tail buffer while its end could still be the start of a
  placeholder (at most 32 characters); the buffer is released at the stream's end event, at
  `finish`, on an error and when the stream ends. Nothing else is delayed.
- Generated (non-streaming) results have their text, reasoning and tool calls unmasked the same way.
- Text tool calling (`specs/local-model-agent-aids.md`) parses tool calls from unmasked text.

### Tool egress

Restoring placeholders in tool calls is what lets an Edit or Write put the real value in a file. It
would also let a model send a value off the Mac through a tool (`WebSearch "[SECRET_1]"`). So a tool
that sends its input off this Mac runs with the **placeholders kept**, never the restored values.
Design choice: keeping the placeholder, not an extra approval. It needs no new prompt, cannot be
approved by mistake, and the approval (and every hook) sees exactly what the tool will send.

- **Where.** The agent's tool executor (`core/src/tool/executor/privacy-egress.ts`), for every tool
  call of every session (main, subagents, workflow actors, MCP App calls), after the input is
  resolved and before PreToolUse hooks, permission rules, the approval prompt and the handler. It
  replaces, in every string of the input (object keys stay), every value the filter minted a
  placeholder for in the session's task with that placeholder (longest value first, in one pass;
  `PrivacyRedactionMap.remask`). The task store registers this guard
  (`registerPrivacyFilterEgressGuard`, `@orvlet/shared/privacy-filter`) when the first filtered
  model executor is created, so it exists whenever a mapping can exist. Only placeholders are
  logged, with the tool name and the destination.
- **Which tools** (`ToolEntry.resolvePrivacyEgress` names the destination; a tool without it is
  local):

  | Tool | Keeps placeholders |
  |---|---|
  | `WebSearch` | always (the query goes to a search provider) |
  | `WebFetch` | always (the URL goes to its host) |
  | Browser Use (`mcp__node_repl__js`) | always (the code navigates and fetches; a URL in it cannot be told apart reliably) |
  | Other MCP tools and `ReadMcpResource` | when the server's transport is `http` or `sse`, or unknown; a `stdio` server gets the values |
  | `Bash`, `TerminalStart`, `TerminalWrite` | unless the command sandbox runs the command with network `off` (`specs/command-sandbox.md`); leaving the sandbox (`dangerouslyDisableSandbox`), the allowlist proxy, network on and an unsandboxed Mac all keep them. `TerminalWrite` is judged by the current setting, not by how the session was started |
  | Everything else (Read, Edit, Write, Glob, Grep, local LSP and the like) | no: they get the real values as before |

- **When.** Whenever the session's task has a mapping, that is, after any request of the task went
  through the filter. A task that later switches to an unfiltered (local) provider keeps getting
  placeholders in these tools until the agent restarts (fail closed). A task that never sent a
  filtered request is untouched. If a tool's destination cannot be determined (an error), it
  counts as leaving the Mac.
- **What the model sees.** The call's result is for the placeholder text (a search for
  `[EMAIL_1]` finds nothing about the person); the transcript and the tool row show the input with
  placeholders.

### Failure semantics

The filter fails closed: if masking throws, the request is not sent and the turn fails with the
error ("Privacy filter: …"). It never falls back to sending the unmasked request. Tool-call
arguments nested more than 64 levels deep count as a masking failure, so no string is skipped. A disabled filter
or a local endpoint adds no work to the request.

## Reporting

- The adapter reports each filtered request's placeholders (never values) to the runtime through
  the invocation context. The runtime collects them per session and attaches them to the next
  `model_complete` event of that session as `privacyRedactions: { placeholders: string[] }` (at most
  500 per request). Requests that have no `model_complete` of their own (titles, compaction, the
  reviewer) are therefore counted in the next model response of the same session.
- The CLI projection folds them into the turn header row as `privacy: { placeholders }` (union,
  at most 500 per turn). Snapshots and events from earlier builds have no field.

## Interface

- **Provider card** (Settings → Models → provider): a **Privacy filter** group for a cloud
  provider (and for a local-network provider marked as forwarding): the switch "Redact secrets and
  personal data before requests leave this Mac", the category checkboxes, a terms box (one term per
  line) and the note that values are restored in answers and tool calls and that the mapping is kept
  in memory only. A provider on this Mac shows one line instead: "Requests to this provider stay on
  this Mac or your local network." with the forwarding checkbox.
- **Turn.** A turn whose requests redacted anything shows, below its answer and always visible
  (not only on hover), a shield with the number of redacted values (for example "3"). Its popover, "Redacted before sending", lists each category
  with its count and each placeholder with **Show**, which asks the task's agent for the value
  (`session/privacyFilterReveal`) and shows it until the popover closes. After an agent restart the
  value is gone ("No longer available: the mapping is kept in memory only.").
- **Composer.** While the selected model's provider has an active filter, the composer footer shows
  a shield labelled "Privacy filter" whose tooltip says what it does; the counts are on each turn.
- `session/privacyFilterReveal` `{ sessionId, placeholder }` → `{ sessionId, value: string | null }`
  is routed like `session/lastModelRequest`: to the agent that owns the workspace, never starting
  one. It answers only for the session's own task mapping.

## Known limits

- The per-turn shield comes from live events; a transcript reopened after an agent restart shows no
  shield, and the values can no longer be revealed.
- A request that is not part of a turn (a title, a compaction) is counted in the session's next
  model response.
- With Text tool calling, a restored value containing quotes or line breaks inside a tool call in
  the model's text can make that call invalid JSON; native tool calling has no such limit.
- Tool egress covers the tools in the table. Computer Use typing into another app, a local stdio
  MCP server or a sandboxed command that itself forwards data elsewhere, and a script the model
  writes to a file with the real value and runs later with network are not tracked beyond it.
- A literal placeholder the user types after the same placeholder was minted in the task (for
  example `[EMAIL_1]` in pasted test code) is ambiguous: the model's echo of it is restored to the
  value.
- After an agent restart the mapping is rebuilt in order of appearance; if requests outside the
  conversation (a title) had minted numbers first, a provider-signed reasoning block may no longer
  match and the runtime's signature repair drops the signature.

## Verification

- `apps/orvlet-cli/packages/adapters/test/privacy-filter-corpus.test.ts`: detector precision and
  recall on the fixture corpus, printed per category.
- `apps/orvlet-cli/packages/adapters/test/privacy-filter-masking.test.ts`: round trip; stable
  numbering; reserved literal placeholders; streaming unmask at every split point of every
  placeholder in text, reasoning and tool-input deltas; JSON escaping; tool-call arguments; minted
  placeholders only.
- `tests/privacy-filter-egress.test.ts`: a filtered model's tool calls through the real filter
  executor and the real tool executor and tool entries (handlers replaced by recorders): WebSearch,
  WebFetch, Browser Use, a remote MCP server, Bash and TerminalStart with network run with
  placeholders; Write, a stdio MCP server and Bash/TerminalStart with the sandbox network off get the
  values; leaving the sandbox, the allowlist and an unsandboxed Mac count as network; a task without
  a filtered request is untouched; re-masking is the exact reverse of restoring.
- `tests/privacy-filter-paths.test.ts`: a fake cloud provider
  (HTTP on `127.0.0.1` with `endpointLocality: "remote"`) records every request body; one test per
  path above asserts that no raw secret arrives and that the answer comes back unmasked; a local
  provider and a provider with the filter off are untouched byte for byte; a large task is masked
  within the stated time budget.
- Real app (isolated profile, fake cloud provider): the turn footer shows the count, the fake
  provider log shows placeholders, and an Edit tool call writes the real value to the file.

Last run (2026-09-26): negatives 0 of 6,600 flagged (false-positive rate 0.000%, 33 classes of
200 samples); positives 3,400 of 3,400 detected. Over this repository's 5,012 source and spec files
(57.8 MiB, 2.2 s) every detection was reviewed: 1,211 email addresses (third-party notices, author
fields, fixtures), 17 secrets (all secret-shaped test fixtures) and 52 IP addresses (examples and
tests); none was something other than its category. A 2,000-message, 4.2 MiB history is masked in
about 110 ms on the first request and about 3 ms once cached. In the isolated app with a fake cloud
provider on 127.0.0.1 (`endpointLocality: "remote"`) the provider received only `[EMAIL_1]`,
`[SECRET_1]` and `[TERM_1]` in all three requests (two turn steps and the title), the answer showed
the real values, the Write call wrote them to the file, and the turn showed a shield with 3.
