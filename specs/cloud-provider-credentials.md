# Cloud provider credentials and request options

## Goal

Some model services do not take a static API key: Amazon Bedrock signs every request with AWS
Signature Version 4, Google Vertex AI takes short-lived OAuth access tokens, and many companies
issue keys through their own command-line tools. Orvlet supports these as opt-in provider
configurations without becoming a client of any one vendor:

- a provider may name a **credential source** (`access.credentialSource`) instead of a saved key:
  an **API key helper** command, **AWS credentials** or **Google Application Default
  Credentials**;
- a new API format, **Amazon Bedrock Converse** (`api.type: "bedrock-converse"`), and two
  Anthropic Messages endpoint variants (Bedrock InvokeModel, Vertex AI rawPredict);
- optional **request options** (speed / service tier, answer verbosity, reasoning-summary level),
  sent only where the provider's API accepts them.

Nothing here is preselected. There are no Bedrock or Vertex templates, model lists, regions or
projects in the builtin catalog: the user creates a custom provider, chooses the API format and the
credential source, and enters the region, project and model ids themselves. A provider without the
new fields behaves exactly as before, and files without them parse unchanged.

Orvlet never fabricates a credential. When a source cannot produce one, the request fails before
any network I/O to the model endpoint with a message that says what to do (for example "Run
`aws sso login --profile work`").

## Configuration

`access.credentialSource` is optional, nullable (null removes it) and one of:

| `type` | Fields | Credential produced |
| --- | --- | --- |
| `command` | `command` (argv array, 1–32 items), `ttlSeconds` (0–86,400, default 300), `timeoutMs` (1,000–120,000, default 15,000) | The helper's standard output, used as the provider's API key |
| `aws` | `region` (for example `us-east-1`), `keys`: `profile` (with optional `profile`, default `default`), `environment` or `stored` | Temporary or long-term AWS credentials, used to sign each request |
| `google-adc` | `credentialsFile` (optional absolute path) | A Google OAuth access token, sent as `Authorization: Bearer` |

- A credential source replaces the saved key as the provider's authentication; it satisfies the
  provider completeness rule that otherwise requires an API key or a custom header for a cloud
  endpoint. The exception is `aws` with `keys: "stored"`, which needs saved keys.
- A credential source cannot be combined with a credential pool (`access.keyPool`), because a
  pool rotates saved keys and a source produces its own; such a configuration is invalid.
- `aws` is valid only with the API formats `bedrock-converse` and `anthropic-messages`;
  `google-adc` only with `anthropic-messages` and `openai-chat-completions`. `command` is valid with
  every format.
- The command, region, profile name and file path are not secrets and are stored in the provider
  file. Custom request headers still work alongside every source.
- Settings shows the source in the provider card's **Authentication** group (below the API
  format): **API key**, **API key helper command**, **AWS credentials (SigV4)** or **Google
  Application Default Credentials**, listing only the sources the API format accepts. With a source
  the API key field and the API keys (pool) group are hidden; stored AWS keys have their own
  **Access key ID**, **Secret access key** and optional **Session token** inputs that are never
  shown again. Region, project, profile and model ids are typed by the user; the card never
  suggests a region, project or model.

### Endpoint formats

| API format | Credential source | Requests go to |
| --- | --- | --- |
| `bedrock-converse` | `aws`, or none (a Bedrock API key sent as `Authorization: Bearer`), or `command` | `{baseUrl}/model/{modelId}/converse-stream` (streaming) or `/converse` |
| `anthropic-messages` | `aws` | Bedrock InvokeModel: `{baseUrl}/model/{modelId}/invoke-with-response-stream` or `/invoke` |
| `anthropic-messages` | `google-adc` | Vertex AI: `{baseUrl}/publishers/anthropic/models/{modelId}:streamRawPredict` or `:rawPredict` |
| `openai-chat-completions` | `google-adc` | Vertex AI's OpenAI-compatible endpoint (`{baseUrl}/chat/completions`), for Gemini and other Vertex models |

- For Bedrock the base URL is the runtime endpoint of the region
  (`https://bedrock-runtime.<region>.amazonaws.com`) or a VPC endpoint the user enters; the card
  offers **Use https://bedrock-runtime.<region>.amazonaws.com as the base URL** when the user
  typed a region and the base URL is empty or the regional URL of another region; nothing changes
  until the user presses it.
- For Vertex the base URL is `https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>`
  (`https://aiplatform.googleapis.com/…/locations/global` for the global region), with
  `/endpoints/openapi` appended for the Chat Completions format. The card composes it from
  **Project** and **Region** inputs (offered as **Use … as the base URL**) and reads them back from
  a stored URL; the URL remains the single stored value.
- InvokeModel and rawPredict requests carry the Anthropic Messages body without `model` and
  `stream`, plus `anthropic_version` (`bedrock-2023-05-31` or `vertex-2023-10-16`). An
  `anthropic-beta` header becomes the body's `anthropic_beta` list on Bedrock. The API key headers
  the Anthropic SDK adds are removed; the credential is the signature or the bearer token.
- Converse requests are translated from the Chat Completions request the model adapter builds:
  system messages become `system`, user and tool messages become `user` turns (tool results as
  `toolResult` blocks), assistant tool calls become `toolUse` blocks, inline images (data URLs)
  become `image` blocks, adjacent turns of the same role are merged, `max_tokens`, `temperature`,
  `top_p` and `stop` become `inferenceConfig`, tools become `toolConfig` (`tool_choice`
  `required` → `any`, a named function → `tool`; `none` sends the tools without a choice because
  Bedrock requires the tool configuration when the history holds tool blocks). `serviceTier`,
  `performanceConfig` and `additionalModelRequestFields` pass through unchanged, so a model rule can
  declare model-specific fields there. Other Chat Completions fields are not sent. Reasoning text
  in earlier assistant turns is not replayed (Converse would need the provider's signature for it).
  An image by URL instead of inline data fails with a clear message.
- Responses are translated back: Converse `converse-stream` and InvokeModel streams arrive in the
  AWS event-stream binary framing; each frame's prelude and message CRC-32 is checked, and a frame
  with a bad checksum ends the stream with an error. Empty transport chunks and chunks that do not
  yet contain a complete event are buffered; reading continues until a complete event or stream
  completion. Converse text, reasoning (`reasoningContent`)
  and tool-use deltas become Chat Completions chunks, the stop reason becomes `finish_reason`
  (`end_turn`/`stop_sequence` → `stop`, `tool_use` → `tool_calls`, `max_tokens` → `length`,
  guardrail and content filtering → `content_filter`) and usage becomes the final usage chunk
  (including `cacheReadInputTokens` as cached prompt tokens). InvokeModel chunks carry Anthropic
  stream events and become the same server-sent events the Anthropic API sends. Vertex rawPredict
  already streams server-sent events and passes through.
- Errors are normalized so the existing failure classifier and fallback work: an AWS error body
  (`{"message": …}` with `x-amzn-ErrorType`) becomes a standard error object whose type is the AWS
  error name; an in-stream AWS exception (`throttlingException`, `serviceUnavailableException`, …)
  becomes an error event. Throttling maps to a rate limit, so model fallback and retry behave as
  for any provider.
- **Fetch models** is unchanged for `command` (the helper's key is used for the listing request) and
  for `google-adc` (the access token is used). Bedrock has no model listing on its runtime
  endpoint, so a Bedrock provider says "Enter the Bedrock model or inference profile ids you have
  access to" instead of fetching.

## Ownership

- The **Local Host** that owns the provider's credential store (`createProviderRequestAuthResolver`)
  owns every credential source: it runs helper commands, reads AWS and Google files, calls token
  endpoints and holds the per-provider cache. The cache is memory only, per Host; nothing a source
  produces is written to disk, the provider file, settings or renderer state.
- The **agent** receives the credential for one model request through
  `interaction/requestProviderRuntimeHeaders` and applies it: a bearer key as today, or AWS
  credentials with which it signs each HTTP request (the body must be known to sign it). It never
  reads AWS or Google files and never runs the helper.
- Main is not involved. A remote workspace resolves sources on its own Host with that host's files
  and environment; nothing is copied between hosts.

## Protocol

All additions are optional and runtime-validated; agent and Host come from the same build.

- `requestAuth` gains `aws: { accessKeyId, secretAccessKey, sessionToken? }`, sent only for a
  provider whose source is `aws`.
- The success response gains `credentialRefreshable: true` when the credential came from a source
  that can produce a new one (every source; not a saved key).
- The request params gain `credentialRefresh: true`: the previous physical request with this
  credential was rejected as unauthenticated. The Host drops that provider's cached credential and
  resolves it again (running the helper again, re-reading the files, requesting a new token).
- `credentialBinding.credentialRef` becomes optional and the binding gains `credentialSource` (the
  source type). The Host refuses a request whose binding names a different source type, API format
  or base URL than the provider now has, as it does for a changed credential reference.

## Refresh on rejection

- A physical request rejected with HTTP 401 — or 403 whose AWS error type is `ExpiredToken`,
  `ExpiredTokenException` or `UnrecognizedClientException` — is sent once more with a refreshed
  credential when the Host marked it refreshable. The refresh sends `credentialRefresh: true`; the
  identical request (URL, body, other headers) is re-sent with only the credential replaced (AWS
  requests are signed again). At most one refresh per physical request, so a helper that always
  prints a rejected key cannot loop. The second response is returned as it is, and a second 401
  takes the existing authentication failure path (never model fallback).
- The refresh happens at the HTTP layer before any response body reaches the model stream, like
  credential pool rotation (`specs/credential-pools.md`).
- Every credential value the agent receives, including refreshed ones and the AWS secret and
  session token, is added to the request's credential redactor, so diagnostics, model I/O records
  and the request inspector never show it.

## API key helper

- The command is an argv array run **without a shell** (`spawn(argv[0], argv.slice(1), { shell:
  false })`): no globbing, pipes, variables or quoting are interpreted. A user who needs a pipeline
  runs a script. `argv[0]` is an absolute path or a program name resolved on the Host's `PATH`.
- It runs with the Host's environment, standard input closed, in the user's home directory.
- Its standard output, trimmed, is the key. Output that is empty, longer than 16 KB or spans
  several lines is refused ("The API key helper must print only the key on one line.").
- A helper that does not exit within the timeout is killed (`SIGKILL` to the process) and the
  request fails with "The API key helper did not finish within 15 seconds." A non-zero exit fails
  with "The API key helper exited with code 2." Neither message contains the helper's output or
  standard error, and neither is logged anywhere; logs name only the provider id, the duration and
  the outcome (`event: "provider.credential.helper"`).
- The key is cached for `ttlSeconds` (default 300 seconds; 0 runs the helper for every request).
  Concurrent requests share one running helper. A refresh request (401) drops the cache and runs the
  helper again. Changing the provider's credential source drops the cache.

## AWS credentials

The user chooses the source explicitly; there is no hidden default chain.

- `keys: "profile"` reads the named profile (`default` when unset) from the AWS shared files:
  `AWS_CONFIG_FILE` or `~/.aws/config`, and `AWS_SHARED_CREDENTIALS_FILE` or `~/.aws/credentials`
  (the Host's environment and home directory). In order:
  1. `role_arn` profiles without an explicit `source_profile` (including web identity) are not supported and fail with "AWS profile
     'x' assumes a role, which Orvlet does not support. Use credential_process (for example `aws
     configure export-credentials --profile x --format process`) or an SSO profile.";
  2. IAM Identity Center (SSO) profiles (`sso_session` with its `[sso-session name]` section, or the
     legacy `sso_start_url` and `sso_region`, plus `sso_account_id` and `sso_role_name`) use the
     token the AWS CLI cached in `~/.aws/sso/cache/<sha1 of the session name or start URL>.json`
     to request role credentials from the SSO portal of `sso_region`
     (`GET /federation/credentials`). A missing or expired token fails with "Run `aws sso login
     --profile x`"; Orvlet does not start a browser login or refresh the SSO token itself;
  3. `credential_process` is split into an argv (single and double quotes and backslash escapes, as
     a POSIX shell would split words, without expansion) and run without a shell under the helper
     rules above (30-second timeout); its JSON (`Version: 1`, `AccessKeyId`, `SecretAccessKey`,
     optional `SessionToken` and `Expiration`) is the credential;
  4. `aws_access_key_id` / `aws_secret_access_key` (and `aws_session_token`) in the credentials file,
     then in the config file.
- `keys: "environment"` uses `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`
  of the Host's environment. This is the one case where Orvlet uses a credential from the process
  environment for a user-configured provider, and only because the user chose it. An app started
  from the Dock usually has none of these, and the message says so.
- `keys: "stored"` uses keys the user pasted into the card. They are saved as the provider's API
  key credential in the credential store (`specs/provider-credentials.md`) in the form
  `ACCESS_KEY_ID:SECRET_ACCESS_KEY` or `ACCESS_KEY_ID:SECRET_ACCESS_KEY:SESSION_TOKEN`, never in the
  provider file. The card has separate inputs for them and never shows them again.
- Credentials are cached until five minutes before their expiration, at most 15 minutes (so a
  changed file is picked up), and dropped by a refresh request.
- The agent signs each request with SigV4 (`AWS4-HMAC-SHA256`, service `bedrock`, the configured
  region), implemented with `node:crypto`: the canonical request covers the method, the path with
  each segment URI-encoded again (so a model id such as `anthropic.claude-v2:1` or an inference
  profile ARN is signed as AWS expects), the sorted query, the `host`, `content-type` and every
  `x-amz-*` header, and the SHA-256 of the body. `x-amz-security-token` carries a session token.

## Google Application Default Credentials

- The credentials file is `credentialsFile` when set, else `GOOGLE_APPLICATION_CREDENTIALS` of the
  Host's environment, else `~/.config/gcloud/application_default_credentials.json` (what
  `gcloud auth application-default login` writes).
- `authorized_user` files exchange their refresh token at the file's `token_uri` (default
  `https://oauth2.googleapis.com/token`); `service_account` files sign a one-hour RS256 JWT
  assertion for the `https://www.googleapis.com/auth/cloud-platform` scope with the file's private
  key (`node:crypto`) and exchange it at the file's `token_uri`. Other types (external accounts,
  impersonation) fail with a message naming the type.
- A `quota_project_id` in the file is sent as `x-goog-user-project`.
- `token_uri` must be `https:` (or `http:` on loopback, used by tests); token requests never follow
  redirects. Token endpoint errors are reported by their OAuth `error` code only (for example
  `invalid_grant`, with "Run `gcloud auth application-default login` again").
- Tokens are cached until five minutes before `expires_in` ends and dropped by a refresh request.
  A token already inside that five-minute margin when returned is used for the current request but
  not cached, so a short-lived response cannot outlive its OAuth expiration in the Host cache.

## Request options

A provider may set optional request options in its card's advanced settings
(`api.requestOptions`). Files without the field parse unchanged and nothing is sent.

| Option | Values | Label |
| --- | --- | --- |
| `serviceTier` | `priority`, `default`, `flex`, `ultrafast` | **Speed**: Fast, Standard, Economy, Ultrafast |
| `verbosity` | `low`, `medium`, `high` | **Answer length**: Short, Medium, Long |
| `reasoningSummary` | `auto`, `concise`, `detailed` | **Reasoning summary** |
| `imageDetail` | `auto`, `low`, `high`, `original` | **Image detail**: Automatic, Low, High, Original |
| `promptCacheRetention` | `standard`, `extended` | **Prompt cache retention**: Standard, Extended (`specs/provider-cache-controls.md`) |
| `responseStorage` | `off` | **Response storage**: Off (stateless); Responses only (`specs/openai-responses-stateless-reasoning.md`) |
| `responsesTransport` | `websocket` | **Responses transport**: WebSocket; Responses only (`specs/openai-responses-websocket.md`) |

Each option is mapped by one shared function (`mapProviderRequestOptions` in `@orvlet/provider`)
that the model adapter uses to build the request and the card uses to explain it:

| API format (endpoint) | Speed | Answer length | Reasoning summary | Image detail |
| --- | --- | --- | --- | --- |
| Responses | `service_tier` (`priority`, `default`, `flex`, `ultrafast`) | `text.verbosity`, with `text.format` `{ "type": "text" }` when the request sets no format | `reasoning.summary`, only when the request carries a reasoning level | `detail` on each `input_image` part without one |
| Chat Completions | `service_tier`; Ultrafast not supported | `verbosity` | not supported | `image_url.detail` on each `image_url` part without one |
| Chat Completions on Vertex AI | not supported | not supported | not supported | not supported |
| Anthropic Messages | `service_tier`: Fast → `auto`, Standard → `standard_only`; Economy and Ultrafast not supported | not supported | not supported | not supported |
| Anthropic Messages on Bedrock or Vertex AI | not supported | not supported | not supported | not supported |
| Bedrock Converse | `serviceTier.type` (`priority`, `default`, `flex`); Ultrafast not supported | not supported | not supported | not supported |

Response storage and Responses transport are not body fields: the adapter sets `store: false`
through the SDK, or sends the Responses requests over a WebSocket. Every other API format shows
"Not sent: <API> has no response storage setting." (or "Responses transport").

Prompt cache retention is sent only to the vendors' own hosts: Responses or Chat Completions on
`https://api.openai.com` get `prompt_cache_retention` (`in_memory` or `24h`); Anthropic Messages on
`https://api.anthropic.com` gets `ttl` (`5m` or `1h`) on each existing `cache_control` mark without
one (skipped when the request has no mark). Every other endpoint, including Bedrock, Vertex AI, the
Orvlet Engine and local servers, shows "Not sent: only OpenAI's API (api.openai.com) and
Anthropic's API (api.anthropic.com) accept a prompt cache retention; <API> here has none."

After the API format, the model's own declaration applies (`properties.requestControls`,
`specs/model-capability-lifecycle.md`): a speed the model does not offer on this provider, or an
answer length, reasoning summary or image detail it does not accept, is not sent and is noted with
the model's name. A provider's refusal of a sent option, model or tier is relabeled as described
there and never retried.

- An unsupported option is never sent. The card shows each chosen option that the provider's API
  format does not support with the note "Not sent: <API> has no <option> setting." and the
  runtime logs it once per provider (`event: "model.request_options.ignored"`), so a choice is
  never silently dropped.
- **Ultrafast** is OpenAI's premium low-latency tier (`service_tier: "ultrafast"`), which OpenAI
  documents for the Responses API only and for specific models. Orvlet sends it only for the
  Responses format of a cloud endpoint; every other format shows "Not sent: <API> has no
  Ultrafast speed." and logs it like any unsupported option. A provider whose base URL is on this
  Mac or the local network (loopback, private, CGNAT, link-local, unique-local or `.local`, the
  same rule as the local response timeout) is not OpenAI's service, so Ultrafast is never sent to
  it ("Not sent: Ultrafast is a cloud tier, and this provider runs on this Mac or the local
  network."). Orvlet Engine providers are stored at the loopback placeholder endpoint and count as
  local. The provider card offers Ultrafast only for a cloud Responses endpoint; a value saved
  earlier still shows its "Not sent" note. Orvlet does not check the model: a cloud server that
  does not accept the value answers with an error, which is shown as the request error. Orvlet
  never retries with another tier, so a user is never billed for a tier they did not choose.
- **Other speeds on this Mac.** Fast, Standard and Economy are cloud processing tiers too: a provider
  on this Mac or the local network is sent one only when the model's declaration lists it (an
  endpoint that forwards to a cloud provider); otherwise the note says the speed is not sent
  (`specs/model-capability-lifecycle.md`, "Speeds on this Mac").
- The reasoning summary is added only to a request that already carries `reasoning` (a model with a
  reasoning level other than `default`), because a model without reasoning may reject the field.
- With an answer length on the Responses format, Orvlet also writes the API's documented default
  output format (`text.format` `{ "type": "text" }`) when the request has none, because some
  OpenAI-compatible servers refuse a `text` object without a format (LM Studio answers HTTP 400
  "Required", `param: "text.format"`). A format the request already sets (structured output) is
  kept.
- The options apply to every request of the provider (main sessions, subagents, workflow actors,
  compaction and titles), after the model's own option map, and they never replace a field the
  model's rules already set.
- Choosing a speed can change the price a provider charges; Orvlet's cost estimates
  (`specs/model-cost-and-budgets.md`) do not model service tiers.

## Verification

Tests run only against fake local servers and fixture files in a temporary `HOME`; they never
contact AWS or Google and never read the user's real `~/.aws` or gcloud files.

`tests/provider-request-options-live.test.ts` is opt-in: with `ORVLET_LIVE_LMSTUDIO_BASE_URL` and
`ORVLET_LIVE_LMSTUDIO_MODEL` it drives the real model adapter against LM Studio on this Mac through a
loopback recorder (Responses with each answer length and summary level, Responses without a
reasoning level, Chat Completions) and checks that the fields are sent and the real server answers.
LM Studio accepts both options but does not act on them: it echoes the summary level and returns the
model's raw reasoning instead of a summary, and answer length does not change the answer. Whether a
provider writes the requested summary and shortens or lengthens the answer is an owner check against
a cloud provider (`ORVLET_LIVE_OPENAI_API_KEY`, `ORVLET_LIVE_OPENAI_MODEL`, same file).

`packages/ui/test/providerRequestOptionsPersistenceRow860.test.tsx` exercises the mounted request
option controls through the public provider settings service with disposable configuration files.
It checks independent choices, clearing, read-only controls, write failures and cold restart.
These persistence checks do not qualify real-provider acceptance of answer verbosity or reasoning
summaries, and do not establish Electron interaction or model behavior.

- `tests/aws-sigv4.test.ts`: the published AWS SigV4 test-suite vectors (`get-vanilla`,
  `post-vanilla`, a query string, a session token), double encoding of a model id with `:` and an
  ARN path, and the event-stream decoder (headers of every type, CRC failures).
- `tests/cloud-provider-credentials.test.ts`: the Host resolver with fixture files — AWS static
  profile, credentials-file precedence, `credential_process` (argv splitting, no shell, JSON,
  timeout), SSO through a fake portal, expired SSO token, `role_arn` refusal, environment keys,
  stored keys, caching and refresh; Google `authorized_user` and `service_account` flows against a
  fake token endpoint (JWT verified with the public key), quota project header, token caching and
  refresh; the helper's timeout, non-zero exit, multi-line output, TTL cache, shared in-flight run,
  refresh, and that no helper output or secret appears in errors or logs.
- `tests/cloud-provider-requests.test.ts`: the real model adapter against fake Bedrock and Vertex
  servers — Converse streaming with text, reasoning and tool calls, a tool-result round trip, the
  SigV4 `Authorization` header verified by the fake server, InvokeModel streaming for Anthropic
  Messages, Vertex rawPredict with a bearer token, error and throttling normalization, refresh on
  401 (helper runs again, AWS request re-signed) and no secret in logs or the captured request.
- `tests/provider-request-options.test.ts`: the mapping table, bodies recorded by a fake server for
  each API format, options never sent where unsupported, the reasoning-summary condition, and
  schema validation of the new provider fields.
- `packages/ui/test/providerCredentialSource.test.ts`: the card's source choices per API format,
  draft round trips and validation, stored AWS key joining and request option changes.
- Not verified by tests: real AWS, Bedrock, IAM Identity Center, Google OAuth and Vertex AI
  endpoints, and the settings card in the running app.

### Explicit AWS source-profile role chains

A selected shared profile with `role_arn` and `source_profile` resolves its named source profile
through the existing Host credential resolver, then calls regional STS AssumeRole through
`awsRoleAssumption.ts`. Cycles and chains beyond eight profiles fail before a request. The
profile owns region, session name, duration and optional external ID; returned credentials
remain transient in the owning Host. Web identity and ambient `credential_source` profiles
remain unsupported. A test-only loopback STS seam never changes production endpoint selection.
