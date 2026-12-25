# Model cost and budgets

## Goal

Show what a task costs next to the tokens it used, and let the user cap what a goal or an
automation run may spend. Orvlet has no preferred vendor and no price catalog: a cost exists only
when the user entered a price for the model that served the request. Nothing is fetched, guessed
or sent anywhere; all figures are local estimates from the token counts the server reported.

## Price

- Each model has an optional **Price (USD per 1M tokens)** in its settings (Settings → Models →
  edit model): **Input**, **Output** and **Cached input**. It is stored as `properties.price`
  (`{ inputPerMillion?, outputPerMillion?, cachedInputPerMillion? }`, each a non-negative number
  of US dollars per million tokens, at most 1,000,000) in the model's personal configuration
  (`manualProviderModelRules` in `provider_config.json`), next to `promptProfile`.
- Configurations without the field parse unchanged and mean "no price". Clearing every input
  removes the field. A price is never recommended, prefilled or restored by the recommended
  configuration; Restore recommended configuration removes it with the other manual values.
- Local models have no price unless the user enters one. The builtin catalog contains no prices.
- Only the user's own number is used; a price with no field set is the same as no price.

A price may also carry a **cache write** rate (`cacheWritePerMillion`, row 3118; Settings → Models → price
fields "Cache write", `cache_write` in an imported model metadata file). Prompt tokens the provider reports as
written to its cache are priced at it; when it is empty they cost the input rate, like cache read tokens
(`cachedInputPerMillion`, "Cache read") do. `computeUsageCostUsd` takes the split, and the runtime passes the
request's `cacheWriteTokens`.

## Cost of a request

The runtime prices each model request when it completes, with the price of the model that served
it at that moment. Changing a price later does not rewrite recorded costs.

- `inputTokens` from the runtime already includes cached prompt tokens (AI SDK v6 usage). Cost =
  (input − cached) × input price + cached × cached-input price + output × output price, divided
  by one million. The cached-input price defaults to the input price. A price field left empty
  costs nothing for its tokens. Output tokens include reasoning tokens.
- A model without a price has no cost. It is never shown as `$0.00`; its cost is `—`.
- The request's `model_complete` event carries an optional `cost` object with the serving
  `providerId`, `modelId` and, when the model has a price, `costUsd`. The local usage store
  (`model_usage.cost_usd`, migration `0024_model_usage_cost`) records the same value; rows written
  by earlier builds have no cost and count as unpriced.
- Usage records keep their existing 30-day retention; per-task and statistics totals cover what
  the store still holds.
- After a model fallback (`specs/provider-neutral-models.md`, "Model fallback") the failed request is
  recorded with the model that failed and every later request with the fallback model that served
  it, at that model's price; budgets count the same records, so a goal or automation budget covers
  the fallback model's spend.

## Showing cost

One formatter (`formatCostUsd` in `packages/shared/src/model-cost.ts`): `—` when no request had a
price, US dollars with two to four decimals below $100 (two above), and a `≥` prefix when some of the tokens
came from models without a price (the known part is a lower bound).

- **Turn**: the finished turn's footer shows the turn's cost next to its speed when at least one
  main-session request of the turn had a price; the tooltip adds `Cost $0.0123`. Turns of unpriced
  models show no cost in the footer (they are free or unknown), never `$0.00`.
- **Task**: the task header shows the task's cost (all requests recorded for the task, including
  compaction, titles, goal verification and advisor consultations, `specs/advisor-model.md`) when
  any of them had a price. The `/cost` command
  shows the task's tokens and cost by model. The header, the status bar and the context card's
  **Task cost** row show the task's total **with its subagents and workflow actors**: the task's own
  per-model usage plus every child row of the per-agent ledger (`summarizeTaskTotalCosts`); a host that
  reports no per-agent rows gives the task's own session only. The `/cost` panel keeps its per-model table
  for the task's own session and adds "Task total with its subagents and workflow actors: <cost>" under the
  **By agent** table. The figures come from the usage store (SQLite), so the same total is read after the
  agent process stops and starts again (`apps/orvlet-cli/packages/bootstrap/test/v4-agent-cost-restart.row2071.test.ts`).
- **Served-model warning** (ledger row 1872): when the task's recorded usage shows the server
  served a model other than the configured one (the same `servedModelIds` comparison as
  `/session`'s **Served model** above), the task header shows a visible warning next to the cost
  badge naming both: "Served by <served model> — configured <configured model ID>". It is shown
  from the same usage read as the cost badge (so it appears and clears with the task's recorded
  usage, including for unpriced local models), a reported value that is not plain is named
  "unknown model" as in `/session`, and nothing is shown when nothing was reported or every
  reported model matches the configured one. It is a warning, not a verdict: it never claims the
  served model is weaker, only that it differs.
- **Project and statistics**: Settings → Usage shows the total cost of the range, the cost of each
  model and a **Cost by project** list (sessions grouped by their local workspace directory).
  Unpriced models show `—`.
- **Tool activity and top tasks** (Settings → Usage, below the cost section): **Tool activity**
  lists each tool of the range with its calls, errors (error rate) and average duration, busiest
  first. **Top tasks** lists the ten top-level tasks of the range with the most tokens: a task's
  tokens include its subagents and workflow actors (child sessions at any depth), and each row
  shows the task title, its folder name, tokens, requests and cost. The list is computed from
  `model_usage` and `session` rows only (`topTasks` in `v4/usage/stats`); it reads no prompt or
  response text, and nothing leaves the Mac. Hosts from earlier builds omit `topTasks` and the
  section is not shown.

## `/cost`

`/cost` in the desktop composer opens a local panel for the current task; nothing is sent to the
model. It lists, per provider and model: requests, input tokens (with cached tokens), output
tokens and cost (`—` without a price), plus the task total and the goal budget when one is set.
The CLI terminal interface has its own command center and does not offer `/cost`.

### Per agent

When the task started subagents or workflow actors that recorded requests, `/cost` also shows a
**By agent** table: the task's own session ("This task (main agent)") and each child session at
any depth (by `session.parent_id`, at most 16 levels), indented by depth, each with its own
requests, input tokens (with cached), output tokens and cost (`—` without a price, `≥` when some of
its tokens were unpriced). A child is labeled by its agent type and short agent id
("general-purpose · agent_5a2c752a", from the child runtime's recorded agent name), never by its
prompt. The rows come from the same usage store in one query (`queryTaskUsage` → `agents`, carried
in `v4/conversation/usage` and the task usage result as an optional `agents` array that older
hosts omit). The per-model table above it keeps covering the task's own session only; the child
sessions' requests appear only in their rows. Sessions that recorded no request are not listed.

Verification: `apps/orvlet-cli/packages/bootstrap/test/v4-agent-cost.test.ts` (a real subagent
through the protocol agent with a priced scripted model: two rows, their own tokens and a cost that
matches the price), `packages/ui/test/taskCostAgentsTable.test.ts` (the rendered table).

### Cache miss causes

The `/cost` panel also lists the latest bounded cache miss facts for this task and its
child agents, with the physical request ID, serving model, recorded time and a likely cause.
The owning runtime persists the completed adapter observation with usage; the panel does not
recompute the cause. The four causes, unknown/older-Host behavior, 200-row limit, privacy
boundaries and additive migration/rollback are specified in `specs/prompt-cache-visualizer.md`.

### `/session`

`/session` in the desktop composer opens a local **Session info** panel for the current task, with
the facts that were otherwise spread over the task menu, `/context` and `/cost` in one place:

- **Stored in**: the agent database file that holds the task's messages (`storagePath` in
  `v4/conversation/usage` and the task usage result, from the session store's own database path),
  with Copy. Orvlet keeps tasks in that SQLite database, not in one file per task; older hosts omit
  it and the panel shows `—`. For a remote workspace the path is on the remote host and is shown
  as "On the remote host: <path>".
- **Task ID**: the task's session ID, with Copy.
- **Messages**: the number of user prompts and assistant messages stored for the task, and their
  sum. An assistant message is one model response, so a turn that used tools has several. The
  agent counts them from its session store (`messageCounts` in `v4/conversation/usage` and the task
  usage result; older hosts omit it and the panel shows `—`): a user prompt is a stored
  message with `semantics.kind: "user_prompt"` from the real user; an assistant message is a stored
  `assistant_response` whose transcript is visible and that is not a composer shell row. Runtime
  notices, timeline markers, compaction summaries, private `!!` prompts and shell rows are not
  messages, and only the active branch counts (a rewound or edited-away branch does not). The
  agent reads the task's messages for this only when asked (`sessionDetails: true`, sent by
  `/session`); the ordinary usage read behind the cost badge and `/cost` does not.
- **Tokens**: input (with cached), output and requests of the task's own session, and the context
  window in use when the conversation reports one.
- **Cost**: the task total as `/cost` shows it (`—` without a price, `≥` when partly unpriced).
- **Model requests**: where this task's prompts went. One line per provider and model that served
  requests of the task's own session (`models` in the task usage result, the same rows `/cost`
  prices; a failed request before a model fallback is listed with the model that failed), with
  the provider's name, the model ID, the request count and the endpoint.

  **Served model** (ledger row 1357): the model ID in the line is the model the server reported it
  served, when it reported one, and the configured model ID otherwise. An OpenAI-compatible server
  (llama.cpp's `llama-server`, the Orvlet Engine, LM Studio, vLLM and similar) names the model in the
  `model` field of every answer and stream chunk. The agent reads it with the provider's metadata
  extractor into `providerMetadata.orvletServedModel.modelId`
  (`apps/orvlet-cli/packages/adapters/src/model/served-model.ts`); that metadata is stored with the
  request's usage row (`model_usage.provider_metadata_json`, plaintext metadata like the model IDs,
  `specs/encrypted-storage.md`). Before it is stored the reported value is reduced to a plain model
  file or name (`normalizeServedModelId`, `packages/shared/src/served-model-id.ts`): control and
  format characters (Unicode Cc and Cf, including bidi overrides and zero-width characters), line
  and paragraph separators and unassigned or private-use code points are removed and the value is
  trimmed; a `file:` URL (percent-decoded) and any absolute, relative or home-relative path (`/`,
  `../`, `./`, `Users/<name>/`, `~user/`, `$HOME/`, `${HOME}/`, `%USERPROFILE%\`, `C:\`, UNC; llama-server
  reports the path of its GGUF file) is reduced to its last segment; a value that is then a folder
  (the path ended with a separator), a home folder (`/Users/<name>`, `/home/<name>`,
  `C:\Users\<name>`, so the user name is never stored as the model), `~`, `~user`, `.`, `..` or a
  variable (`$…`, `%…%`) is dropped, as is an empty value and one longer than 200 characters. An
  `owner/name` repository ID (for example `meta-llama/Llama-3.2-1B-Instruct`) keeps its slash unless
  its owner is a home root (`Users`, `home`), and an Orvlet Engine logical library ID
  (`library/<source>/<model>` or nested `library/<source>/<subdir>/<model>` with plain
  forward-slash segments and no drive, traversal or home-root components, for example
  `library/my-models/mlx-community--Qwen3.8-27B-4bit`) keeps its slashes verbatim so external
  library models do not trigger false served-model mismatch warnings. The task usage result lists the distinct reported values of each provider and
  configured model as `servedModelIds` (at most 4, in the order of their first request; older hosts
  and providers that report nothing omit it). Other provider kinds (OpenAI Responses, Anthropic) are
  not read: the AI SDK fills their response model with the requested ID when the server omits it,
  so it cannot tell a reported model from the configured one.

  When the reported model differs from the configured one, the line reads "<provider> ·
  <served model> · <requests>" and a secondary line says "Configured as <configured model ID>"; when
  the server reported several models for one configured model, they are joined with ", ". When the
  reported model equals the configured one, or nothing was reported, the line shows the configured
  model ID alone. The protocol accepts any 1-200 character value (older and remote hosts did not
  reduce it), so the panel shows a reported value only when it is already plain
  (`isPlainServedModelId`: unchanged by `normalizeServedModelId`); any other value is shown as
  "unknown model", never verbatim. The element carries `data-model-id` (configured) and
  `data-served-model-ids` (the reported values as a JSON array, an unknown one as `null`; absent when
  none), so an ID with a comma stays one ID. The endpoint is read from
  this Mac's provider settings (the provider settings view of the window's own Host) and is
  described with the rules Orvlet already uses for the privacy filter and Work offline:
  - **On this Mac (host:port)**: a loopback base URL (`localhost`, `*.localhost`, `127.0.0.0/8`,
    `::1` and its IPv4-mapped form, and the unspecified address, as Work offline counts it), and
    **On this Mac (Orvlet Engine)** for the Orvlet Engine provider;
  - **On your local network (host:port)**: a private, link-local, CGNAT/Tailscale or `*.local`
    address (`isLocalNetworkHost`);
  - **Cloud (host)**: any other address; a local address the user marked as forwarding to a cloud
    service (`privacyFilter.endpointLocality: "remote"`, `specs/privacy-filter.md`) is shown as
    **Cloud, through host:port**;
  - **Not configured on this Mac**: the provider is no longer in the provider settings, so its
    endpoint is unknown; the panel does not guess;
  - **Endpoint unknown**: the provider settings could not be read, or the provider's base URL is
    missing or not http(s); "Loading..." while the provider settings load.

  The provider settings and the Work offline setting are read from the base services of the
  window's own Host (`useBaseWorkspaceServices`) while the panel is open, never from the services of
  a remote tab that happens to be active.

  In a remote workspace the remote host makes the requests with its own provider settings, so each
  line says **Sent by the remote host** and states nothing about locality. When the task has child
  agents (subagents, workflow actors) the row adds that they may use other models; their requests
  are not attributed to a provider here. When no request is recorded (a task older than the usage
  store's 30-day retention, or one that never reached a model) the row says so; older hosts that
  omit `models` show `—`. The row names endpoints only: it never states a hosted provider's data
  retention, safety review or confidential-computing terms, which Orvlet cannot verify.
- **Work offline**: this Mac's `offlineMode` setting (`specs/offline-mode.md`): "On" says that
  connections that leave this Mac are blocked and recorded in Settings → Privacy & network, "Off"
  that they are not blocked.
- **Retention** (ledger row 1357): how this Mac's configuration keeps the task, from the settings
  of the window's own Host (`useSessionStorageFacts`, `packages/ui/src/task-cost/sessionStorageDisclosure.ts`):
  - an ordinary task: "Kept on this Mac until you delete the task. Nothing deletes it
    automatically." (no automatic transcript deletion exists; deletion is `specs/task-history-deletion.md`),
    then the auto-archive setting (`taskAutoArchiveEnabled`, `taskAutoArchiveOlderThanDays`):
    "Auto-archive is off." or "Auto-archive moves it to Archived <days> days after its last change;
    archiving does not delete it.", then the model input/output records
    (`cli/{debug,rollout}/model-io-<session>.jsonl`): compacted and size-limited, with packaged
    builds keeping only the three most recent sessions, or, with **Keep complete model
    input/output** (`modelIoFullRetentionEnabled`), "kept in full, without size limits or automatic
    deletion";
  - a temporary chat (`specs/temporary-chat.md`, the pane's `temporarySession`): its messages and
    model input/output records are deleted from this Mac when it closes.
- **Encryption**: this Mac's transcript encryption (`specs/encrypted-storage.md`, the Host's
  `encryptedStorageService` status, read under the base services): "Off. The task database and model
  input/output records are not encrypted by Orvlet; FileVault protects them if it is on." (the
  default: encryption is opt-in), the key-unavailable state, an encrypt/decrypt conversion in
  progress or paused ("some stored values may be in either form"), or, when it is on, what
  `specs/encrypted-storage.md` ("What is encrypted") covers and the plaintext stores it lists:
  - "On. In the task database at its default location, messages, tool calls and results, prompt
    history, queued input and to-dos are encrypted on this Mac (AES-256-GCM, with a key protected by
    your Keychain), and so are stored attachment and tool-result files; task titles are not." (with
    **Also encrypt task titles**: "…, and so are stored attachment and tool-result files and task
    titles.");
  - then the plaintext stores `specs/encrypted-storage.md` ("Stays plaintext") lists: "Not encrypted:
    IDs, dates, workspace paths, model and provider names, token usage, settings, collections and
    permission rules; goals, code change summaries (diffs), subagent labels, automations and their
    prompts, workflow journals and runs, model rooms, task outputs and publishing records, suggested
    tasks and chapter pins, project memories and logs; the artifact version store and review comments
    unless Encrypt artifacts and review comments is on; large tool outputs the model reads by path;
    cached copies of image, PDF and video attachments, kept for up to 24 hours; and a task database
    at a custom location (`storage.sessionDbPath`), which is not converted.";
  - then "Model input/output records are not encrypted." (they are written as plain JSONL).
  The row never says "transcripts and attachments are encrypted" without these limits. Without an
  encryption service the row shows `—`, and "Loading..." until the status arrives.

  In a remote workspace both rows say "Set by the remote host." and state nothing about this Mac.
  Neither row describes a hosted provider's own retention or encryption.

Nothing is sent to the model. A draft (no task yet) has no `/session`, and a CLI command of the
same name wins, as for `/cost`.

Verification (`/session`): `packages/ui/test/sessionInfoDialog.test.tsx` (the parsed command and the
rendered panel with the storage path, ID, message counts, tokens and cost; the endpoint of every
serving model on this Mac, the local network, the cloud, a forwarding gateway, the Orvlet Engine,
an unconfigured provider and a remote workspace; the child-agent note; the Work offline row; the
Retention and Encryption rows for plaintext, encrypted (with and without titles), key unavailable,
a running conversion, auto-archive, complete model input/output, a temporary chat, a remote
workspace and an unknown status; the open dialog reading this Mac's base services rather than
another Host's context services, including its auto-archive and encryption status),
`packages/ui/test/sessionDisclosureExportAgreement.row1357.test.tsx` (the served model with the
configured one as the secondary line; a path, home folder or hidden characters from an older or
remote host shown as "unknown model"; a served ID with a comma kept as one ID; the "On" encryption
scope; and that each field of the export comparison in `tests/fixtures/session-export-agreement.mjs`
fails on a disagreement),
`apps/orvlet-cli/packages/adapters/test/served-model.row1357.test.ts` (the reported model read from
an answer and from stream chunks; `file:` URLs, absolute, relative and home-relative paths, bare home
folders and variables reduced to a plain file name or dropped; format and control characters
removed; the 200-character cap),
`apps/orvlet-cli/packages/bootstrap/test/served-model-usage.row1357.test.ts` (the real protocol agent
stores the reported model and returns it in `servedModelIds`),
`tests/fixtures/offline-private-inference-real-app.mjs` (the real app with Work offline on and a
real local model: the panel names only that model, the GGUF file llama-server reported as the served
model with the configured ID as the secondary line, on this Mac at its loopback port; then the
same task exported through Export… as redacted JSON and compared with the rendered panel field by
field, with the dialog's own encryption warning and redaction count, the sampled sockets, the model
server's `/v1/models` and the storage file; `specs/offline-mode.md`, "Private inference on this
Mac") and
`apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts` (`messageCounts` and
`storagePath` from the real protocol agent after real turns).

## Budgets

A budget is a token limit, a cost limit (US dollars) or both. A cost limit counts only priced
requests: tokens of models without a price never count toward it, and the panel says so.

### Goal budget

- `/goal --tokens 200k --cost 2.50 <objective>` sets a goal with a token budget (`k` and `m`
  suffixes are thousands and millions) and a cost budget. Either flag may be omitted; `$` before
  the amount is accepted. The token budget is stored in the existing `token_budget`; the cost
  budget in `session_target.cost_budget_usd` (migration `0024_model_usage_cost`), and the cost
  used by the goal is the sum of recorded request costs of the session since the goal was set.
- After every model request of an active goal's turn the runtime compares the goal's usage
  (tokens accounted so far plus the running turn's tokens; cost as above) with the budget. When a
  limit is reached the turn stops through the runtime's own turn-failure path (the same path an
  external fault uses: the turn ends with a `TurnError` of type `budget_exceeded` and the message
  below), the goal becomes `budget_limited` and no continuation starts. The check runs inside the
  owning runtime, after the request's usage is recorded; it sends no command and does not touch
  owner/lease routing or CommandInbox admission.
- The goal's objective, its generated title and the goal chip in the conversation status panel never
  contain the budget flags: titles are generated from the objective without them, and a title
  stored by an earlier build that starts with flags is shown without them. The chip shows the
  budgets as separate metadata next to the title (`200K tokens · $2.50`); the goal projection
  (`GoalState.tokenBudget`, `GoalState.costBudgetUsd`) carries them and is absent from agents of
  earlier builds.
- The user's own `/goal` message shows the Goal command, the budgets in the same compact form
  (`50K tokens · $0.001`, the typed flags on hover) and the objective. Copying and editing the message
  still use the text as typed. Anywhere in a user message, a `$` followed by a digit is an amount, not
  a skill mention, and is shown as typed.
- Message: `Stopped: token budget reached (201,234 of 200,000 tokens).` or
  `Stopped: cost budget reached ($2.5012 of $2.50).`

### Automation budget

- An automation may have a **Budget per run** (tokens, cost or both) in its editor, stored as
  `budget: { tokenBudget?, costBudgetUsd? }` on the automation. Automations without it parse
  unchanged and are unlimited.
- A stored budget that cannot be read exactly (invalid JSON, not an object, or a present limit that
  is not a positive number) is never treated as unlimited: the automation is listed with
  `budgetUnreadable: true`, and when it is due (schedule, Run now or event) the scheduler does not
  dispatch it. The run is recorded as failed with "Not run: this automation's budget per run could
  not be read…", and a scheduled automation is turned off (permanent dispatch failure) until the
  user sets the budget again. The stored text is kept until then.
- Agents advertise `automationBudget` (and `automationEventTrigger`) in `runtime/capabilities`.
  The Host includes `budget` (and `eventTrigger`) in the automations it returns to an agent
  (`automation/list`, `automation/create`, `automation/update`) only when the agent advertises it,
  because agents of earlier builds validate automations strictly and would reject the whole list.
  The probe is answered once per agent connection; one that does not answer within 2 seconds gets
  the older form for that request and is asked again next time. Agents drop automation fields they
  do not know instead of rejecting the answer.
- The agent's `eventTrigger` schema is strict, so a trigger kind it does not know would fail the
  whole `automation/list` answer, and with it the budget read of every automation run in that
  project. Agents therefore also advertise `automationEventTriggerKinds`, the trigger kinds they
  accept. The Host sends an automation's `eventTrigger` only when its kind is in that list; for an
  agent that advertises `automationEventTrigger` without the list it uses the kinds agents accepted
  before the list existed (`github-checks-failed`, `review-submitted`, `file-changed`,
  `comment-command`, `pull-request-opened`, `script-watcher`, `webhook`, `mcp-event`). Any other
  trigger is left out of that automation (the trigger is read-only, informational context for the
  agent); the automation and its budget are still sent. A GitHub pull-request webhook trigger
  reaches the agent as `{ kind, repository, includeUpdates, includeDrafts }`, never its secret ID.
- A budget is never dropped silently for an agent that may support it: when the probe did not
  answer and the list contains a budgeted automation, `automation/list` fails with "The agent did
  not confirm that it can enforce automation budgets in time, so budgeted automations were not
  sent. Try again." (an agent that answered without `automationBudget` still gets the older form).
- The runtime reads the run's budget from `automation/list` at the run's first model request. When
  that read fails the run stops (fail closed) with `Stopped: the automation's budget could not be
  read, so the run was not continued without it.`; it never continues unbudgeted. The runtime counts
  the run's usage from the run's first model request and stops the run the same way as a goal
  budget, with the same message. The run's outcome is failed with that message.

### Budget accounting rules

- Subagents and workflow actors count: the goal's usage adds the usage of the session's child
  sessions (by `session.parent_id`, at any depth) since the goal was set, and an automation run's
  usage adds its children's usage since the run's first budget check
  (`queryDescendantUsageSince`). Children only start from tool calls, so their spend is checked at
  the next model request of the parent turn.
- A priced model request that reports no token usage has an unknown cost (never `$0`). With a cost
  budget set, such a request stops the run with `Stopped: cost budget cannot be checked because the
  model reported no token usage for a priced request.` Token-only budgets are unaffected.
- A budget stop ends the turn like a cancellation: tool calls the stream already started are
  stopped and settled (`tool_cancelled`) through the streaming tool coordinator before the turn
  fails.

## Acceptance

1. A model with no price shows `—` for cost everywhere and never `$0.00`.
2. With a test price on a llama.cpp model, the turn footer, task header and `/cost` show
   tokens × price, including cached prompt tokens at the cached price.
3. A task that used a priced and an unpriced model shows the priced cost with `≥`.
4. A goal with a small token or cost budget stops mid-turn with the budget message.
5. Existing provider files, databases and automations from earlier builds load unchanged.
6. `apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts`: after two sessions of
   the real protocol agent with a scripted model, `v4/usage/stats` (the source of Settings → Usage)
   reports exactly the recorded requests: tokens by model (input and output sums of every agent
   and title request), the favorite model's share, per-tool call counts (Write, Edit, Read) with no
   errors, sessions, turns, a heatmap and the top tasks (each session's own tokens, the busiest
   first). `tests/usage-analytics.test.ts`: `queryAppUsage` over a migrated in-memory store counts a
   child session's tokens toward its top-level task, orders and limits the top tasks, keeps the
   range, and `buildAppUsageSnapshot` passes the rows through with the daily per-model history
   (`dailyModelUsage`, one entry per day of the range) that the cross-session token chart draws.


### Turn briefs

Optional turn briefs (`specs/turn-briefs.md`) record one auxiliary logical request with query source `turn_brief`. Admission stores a running fact; completion, error or cancellation upserts that fact, preserving the same logical request identity. Actual reported usage contributes to task totals without adding a normal turn. Brief goal-budget admission reads auxiliary usage since the goal began from the existing usage store, alongside accounted main-turn and child usage. It does not sum UI recap records. A requested accounting window older than the usage store's existing retention is incomplete and refuses budgeted brief admission; an old unbudgeted task remains eligible. An outstanding or unreported auxiliary request makes budget admission unavailable rather than assuming zero. Late provider settlement after Cancel is still recorded while the owning runtime/store remains open; it cannot publish a ready brief. A closed store is never reopened to record late output. No provider call starts if its initial usage fact cannot be saved.

## Storage module boundaries

The existing usage repository retains usage writes and the caller-owned admitted SQLite
connection. Same-package query and value-projection modules preserve the original SQL, costs,
unknown-history flags, logical-request counts, cache attribution, limits and 30-day retention.
Query exports remain available at the original usage import path. Released session migrations
may be grouped into immutable definition modules; their entry bytes, SQL, historical checksum
allowlists and order are unchanged. The original migration runner remains the only migration
owner. This extraction adds no migration, database, writer, queue or startup side effect.


## Usage attribution (row 1750)

The usage view (Settings > Usage) breaks the chosen range down by skill, subagent, plugin, MCP server and scheduled loop, and flags cost drivers. Everything is computed from local usage facts; nothing leaves the machine.

- Facts: `usage_attribution` rows (`kind` = `skill`, `plugin`, `mcp`, `loop`, `always_on`; `name`; `session_id`; `turn_id`; `started_at`; `output_bytes`; `estimated_tokens`) written by the runtime next to `tool_usage`. A `Skill` call records `skill` (its name) and, for a qualified name `plugin:skill`, a `plugin` row; an `mcp__<server>__<tool>` call records `mcp` (the server); a turn started by a scheduled automation records `loop` (the automation id); a turn that sent always-applied instructions records `always_on` with a size estimate (characters divided by `ESTIMATED_TOKEN_CHAR_DIVISOR`). Recording failures never fail the turn.
- Rows per kind: `runs` (distinct session and turn pairs), `tokens`, `tokensPerRun` (tokens divided by runs, rounded) and `lastRunAt`. For skills, plugins, MCP servers and loops `tokens` are the model tokens of the turns in which the item appeared ("tokens in turns that used it"; one turn using two skills counts for both). For subagents the rows come from model requests of child sessions grouped by agent name (`runs` = child sessions) and `tokens` are exact.
- Cost drivers: `max-effort` (requests at reasoning level `max` or `xhigh`: count and tokens), `always-on-context` (turns that sent always-applied instructions: count and estimated tokens per turn, flagged when at least 2,000), `large-tool-results` (tool results of at least 100,000 bytes: count, with the largest tool names), `workflows` (row 2775: `Workflow` tool calls in the range and the model tokens of the distinct turns that ran one; flagged at `WORKFLOW_FLAG_TOKENS` = 100,000). Every flagged driver's text names what to change (a lower effort level, fewer always-applied instructions, narrower reads, fewer workflow agents or a smaller model).
- One-click remedies (row 2782): `workflows` turns dynamic workflows off for the next task (row 2775). `max-effort` rewrites the active project's remembered new-task choice to the model's lowest declared reasoning level (`Use low for the next task`), and **Undo** restores the previous remembered choice. The change is recorded in the same local composer-recent record the composer reads; no model request is made and nothing leaves the machine.
- The snapshot carries these as optional `attribution` (older hosts omit it); the Usage panel shows a table per kind and the flagged drivers, and `/usage` prints them.
- Verification: `apps/orvlet-cli/packages/core/test/usage-attribution-record-row1750.test.ts`, `packages/ui/test/appUsageAttributionSection.row1750.test.tsx`, `packages/ui/test/appUsageMaxEffortRemedy.row2782.test.tsx`, and for row 2775 `apps/orvlet-cli/packages/adapters/test/usage-attribution-workflows.row2775.test.ts` (real migrated SQLite: count, tokens of distinct turns, flag, empty range).

## Session explorer (row 2426)

Settings -> Usage lists every chat of the selected range (`Sessions`, below Top tasks). The rows are the
`topTasks` of `v4/usage/stats`, now up to 200 per range (`APP_USAGE_TOP_TASK_LIMIT`); the Top tasks list
shows the first ten. Each row carries the chat title, folder, tokens (its subagents included), responses
(model requests), errors (`errorCount`: requests that ended in an error), the span from its first to its
last request in the range (`firstActiveAt` .. `lastActiveAt`) and cost. A filter box matches the title or
the folder (ignoring case), "With errors" keeps chats with at least one error, and the order is most
tokens, most recent or most errors. Everything is computed from `model_usage` and `session` on this Mac;
no message text is read and nothing is sent anywhere. Hosts from earlier builds omit `errorCount` and
`firstActiveAt`: errors then read as none and the span as a dash.

Code: `adapters/.../usage-app-query.ts` (the query), `shared/src/usage-stats.ts` (schema),
`ui/src/settings/usage-stats/AppUsageSessionExplorer.tsx` and `usageSessionExplorerModel.ts`.
Executed: `packages/ui/test/usageSessionExplorer.row2426.test.tsx` (4: filter, sort, span, the mounted
explorer filtering as the user types) and `v4-turn-data-queries.test.ts` (4, real agent database through
`v4/usage/stats`: errors and first request time per chat). Not run: a packaged Electron run.

### One-click remedy (row 2782)
A flagged `workflows` driver in the usage view carries **Turn off dynamic workflows for the next task**, which sets the app setting `dynamicWorkflowsEnabled` to false; once off, the same place shows **Undo: turn dynamic workflows back on** and a note that it was changed or restored. The other drivers (max effort, always-on context, large tool results) have no app-level setting a click can change, so they only name the setting to change; no default-effort setting exists yet.

## Usage view: model filter and Map to (rows 3118, 3119)

The Usage panel (the status-bar usage chip and Settings → Usage in the classic layout) can change how models
are shown without changing the stored usage (`packages/shared/src/usage-model-view.ts`, setting
`usageModelView`; `UsageModelViewControls`):

- **Filter**: Show all models (default), Hide the listed models, or Show only the listed models. An entry is a
  model id, or `provider/model` to limit the name to one provider. Entries that are not usable (empty, a leading,
  trailing or doubled `/`, control characters) are ignored and listed as "Ignored, not a model name". The
  filter is judged on the model that made the requests, so a mapped model keeps its filter: hiding A hides A's
  usage even when A is mapped to B.
- **Map to**: each model row offers "Map to…" with the configured and recorded models. The model's tokens and cost
  then appear under the target's name and are re-priced with the target's price, cache read and write tokens at
  their own rates; a target with no price makes the moved tokens unpriced (the cost becomes a lower bound).
  Undo removes the mapping and the original row returns. A row that received mapped usage is marked
  `mappedFrom`.
- **Totals**: model rows, the cost total, the pie, the daily trend, the favorite model and the token and cache
  totals of the summary follow the view. Sessions, turns, tools, the heat map and per-project cost are not
  split by model and stay as recorded.
- **Set price**: an unpriced model row offers Set price, which opens Settings → Models where its price is entered.
- Usage is aggregated by the pair `(providerId, modelId)`, including the daily
  projection. Two providers serving the same model name remain separate until an
  explicit mapping combines them. A provider-scoped filter applies to the source
  pair before mapping in both the totals and daily trend, so hiding `p2/same-model`
  keeps `p1/same-model` and its tokens separate. Charts, cost rows and the Map-to
  editor keys retain that pair; a duplicate model name shows its provider in chart,
  row and control labels.
- Cost model rows and daily legend entries expose the same JSON pair in
  `data-usage-cost-model` and `data-usage-daily-model` for identity-specific
  interaction assertions; cost rows also expose their projected token count.
- The session database remains the usage owner. Its read-only query, the existing
  agent snapshot builder, and the runtime-validated shared snapshot carry provider
  identity to the renderer; the view is a pure projection and never rewrites
  stored usage. This adds no persistence migration or new accepted-state owner.
- Daily rows from older hosts may omit `providerId`, like older model rows. Such
  usage keeps the unknown identity: unscoped model filters still work, a
  provider-scoped entry never matches it, and the daily chart never infers a
  provider from the model name. It lines up only with a top model that is also
  unknown. When such a row does not line up with a top model of the same unknown
  identity, the daily chart says that its tokens are included in the day total but
  not drawn as a provider series; it does not invent a series or reattribute them.
- The Map-to editor uses an internal `{providerId, modelId}` identity pair as its
  source key, React key, target option value and Undo key. The pair is distinct
  from display text and from filter/map user syntax, so a literal model id such as
  `p2/same-model` cannot collide with the `provider/model` text for another row.
  New choices are stored as runtime-validated `exactMappings` entries
  (`{source, target}` identity pairs). Settings written by earlier builds stay in
  the legacy `map` text unchanged until the user changes them; the usage view
  introduces no migration that rewrites legacy identities. Normal settings
  initialization may persist schema defaults, including an empty `exactMappings`,
  while preserving legacy filter/map values and unrelated user data. Reset is an
  explicit user choice to clear the view, not a data migration.
- The editor permits at most 200 exact mappings, including self-overrides used by
  Undo. At capacity, adding a new mapping or an inherited-wildcard Undo override
  leaves saved settings intact and explains that an existing mapping must be
  removed first. Replacing an existing source remains allowed at capacity.
- Precedence is exact identity first: an `exactMappings` entry, then an exactly
  qualified legacy key, then a legacy bare key. So `p1/same-model` wins over
  `same-model` for the p1 row whatever the object insertion order. A legacy key
  that is both a qualified identity and another row's literal model id is read as
  the qualified identity (exact over wildcard); the identity mapping covers the
  literal row. A bare legacy key still applies to every provider serving that name
  (its documented meaning).
- Row-specific Undo never deletes a legacy wildcard used by another identity. It
  removes the row's modern mapping and, if a legacy mapping would reappear, saves
  an exact self-target as an explicit unmapped override. The resolver treats that
  override as no mapping and does not re-price it. Other identities keep their
  settings and projection. Conflicting exact targets for one source are ignored
  for that source regardless of order or duplicate count and visibly flagged;
  they never fall through to a legacy wildcard. Hide mode retains records with
  no model identity; only mode excludes them because they cannot match an entry.
- A legacy bare target is accepted only while it names exactly one configured or
  recorded identity. If a later provider adds the same model name, the mapping is
  not re-pinned to catalog order: it is ignored, listed as an actionable invalid
  mapping, and kept in settings so the user can choose a provider-qualified
  target. A target that is not configured or recorded is likewise ignored and
  listed. If legacy target text matches both a qualified pair and another
  identity's slash-bearing literal model id, it is also ambiguous and ignored;
  correction uses an exact editor choice rather than silently changing its price.
- An unknown-provider row (`providerId` absent) is a distinct identity. Mapping or
  undoing that row never moves a known-provider row with the same model name; the
  editor labels it `(unknown provider)` and its accessible name includes that
  identity. A filter entry for a slash-bearing literal model id uses that literal
  text; a `provider/model` entry is read as the qualified identity when one
  exists, matching the precedence above.
- Targets satisfy the same identity validation as filter entries: empty values,
  control characters, a leading or trailing `/` and doubled slashes are refused.
  An absolute-path local model id is therefore not offered as a target, and a
  saved mapping to one is listed as invalid, instead of being offered while the
  parser rejects it. Validation is pure string work: no shell, filesystem or path
  lookup participates.

Verification: `tests/usage-model-view.rows3118-3119.test.ts`,
`tests/model-price-cache-write.row3118.test.ts`, and
`tests/usage-analytics-aggregation.test.ts` (a migrated SQLite database with the
same model id under two providers, through `queryAppUsage` and
`buildAppUsageSnapshot`, plus scoped daily filtering and mapped filter retention).
The source-Electron fixture
`tests/fixtures/usage-model-view-real-app.rows3118-3119.mjs` uses an isolated
background-acceptance profile and a scripted loopback model. It exercises the
actual Usage panel, reversible mapping and repricing, filters, invalid entries,
reset, and Set price navigation. Rebuild and stage the agent bundle with
`node scripts/build-desktop-agent-cli.mjs` as well as the desktop before running
it: a new renderer with an older bundled agent does not qualify current source.
This fixture provides renderer/service evidence, not packaged-app, native-focus
or third-party-provider acceptance.
