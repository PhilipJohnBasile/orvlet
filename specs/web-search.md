# Web search

## Goal

The `WebSearch` tool works with every model, not only with providers that have a built-in search.
The user may pick a search backend in **Settings → Web search**; local and generic
OpenAI-compatible models then search through it. Nothing is sent to a search service the user did
not choose.

## Backends

| id | Name | Needs | Request |
| --- | --- | --- | --- |
| `searxng` | SearXNG | The instance URL (self-hosted; no key) | `GET <url>/search?q=…&format=json` |
| `brave` | Brave Search API | API key | `GET https://api.search.brave.com/res/v1/web/search?q=…&count=…`, header `X-Subscription-Token` |
| `tavily` | Tavily | API key | `POST https://api.tavily.com/search`, `Authorization: Bearer` |
| `exa` | Exa | API key | `POST https://api.exa.ai/search`, header `x-api-key` |
| `kagi` | Kagi | API key | `POST https://kagi.com/api/v1/search`, `Authorization: Bearer` |
| `duckduckgo` | DuckDuckGo (HTML page) | Nothing | `POST https://html.duckduckgo.com/html/` with `q=…` |

- The list is fixed in `packages/shared/src/web-search.ts` (`WEB_SEARCH_BACKENDS`). It is a list of
  protocols the user can point Orvlet at, not a vendor catalog: nothing is fetched to build it and
  no backend is contacted until the user selects it.
- **DuckDuckGo (HTML page)** reads DuckDuckGo's no-JavaScript results page. It is scraping, best
  effort, and labelled so in Settings: it can break when the page changes, and DuckDuckGo may refuse
  automated requests. The agent waits at least 2 seconds between two DuckDuckGo requests in the
  same agent process; a refusal (a bot check page, HTTP 202/403/429) is reported, never retried.
- SearXNG needs its JSON output format enabled (`search.formats: [html, json]` in
  `settings.yml`); a 403 says so. The URL may be on this Mac or the local network. It must be
  `http` or `https`, without user information and without credential-like query parameters (the
  rule of `specs/provider-credentials.md`). Hosted backends are called with the HTTP client's
  public-egress policy; the SearXNG URL is called as configured.
- Requests use the agent's HTTP client (user proxy, custom certificate), a 15 second timeout, at
  most 2 MB of response, no redirects (a redirect is an error) and no retries.

## Custom provider search endpoint

A custom provider entry may declare standalone web search: `api.standaloneWebSearch: { url }` in
the personal provider file (a URL the user runs or trusts; `http` or `https`, no user information
and no credential-like query parameters). Declaring it does nothing by itself.

- Search stays off by default. The tool uses the endpoint only when the user selects the backend
  **Custom provider endpoint** (`provider`) in Settings → Web search and names that provider's ID
  (`webSearch.providerId`). Only a provider that currently declares `standaloneWebSearch` resolves;
  a missing, removed or non-declaring provider is a tool error naming the provider, never a fall
  back to another backend.
- The endpoint is keyless: Orvlet sends no credential to it and never invents one. (A keyed
  endpoint is a follow-up.) It is called as configured, like the SearXNG URL.
- Request: `POST <url>` with JSON `{ "query", "max_results" }`. Answer: JSON
  `{ "results": [{ "title", "url", "snippet"?, "published"? }] }`, normalized, deduplicated and
  domain-filtered like every backend.
- State ownership: the provider file owns the URL; app settings own backend and `providerId`.
  The Host reads the effective provider configuration per request.

Acceptance: with a loopback fixture server, (1) a provider without the declaration is refused,
(2) selecting no backend never contacts it, (3) a declaring provider selected by ID is queried and
its results returned. The Settings row lists only declaring providers, validates the typed ID and
saves only on Save. Verification: `tests/web-search-provider-endpoint-row1943.test.ts` and
`packages/ui/test/webSearchSettings.row1943.test.tsx`.

## Settings

**Settings → Web search** (`webSearch`, in Basics after Browser Use):

- **Search backend**: None (the default) or one of the backends above. None means that only a
  provider's built-in search can be used, as before.
- **Provider** (when **Custom provider endpoint** is selected): a picker of the effective providers
  that currently declare `api.standaloneWebSearch`, plus a free-text **Provider ID** field for an ID
  that is not detected yet. The picker only filters this list; nothing is contacted. The ID is
  validated on save (non-empty, at most 200 characters, no whitespace or control characters). A
  valid ID that no current provider declares can be saved with a warning, because the Host refuses
  it per request rather than silently using another backend. The row says **No credential is sent to
  this endpoint**: the request is keyless by design.
- **SearXNG URL** when SearXNG is selected.
- **API key** for Brave, Tavily, Exa and Kagi: presence text ("Saved") and an empty replacement
  input, **Save key** and **Remove key**. A key is never shown again.
- **Use provider search when available** (on by default): a model whose provider has a built-in
  search keeps using it. Off: the chosen backend is used for every model; with no backend and this
  switch off, `WebSearch` is not offered at all.
- Changes apply to new and resumed tasks.

Stored as `webSearch: { backend?, searxngUrl?, useProviderSearch?, savedKeys? }` in app settings,
read field by field (an invalid field falls back to its default without touching others).
`savedKeys` lists the backends that have a key; it is presence metadata only.

API keys live in the Host's credential store (`credentials.json`, encrypted with the OS keychain
through the existing credential service) under `web-search:<backend>`. The renderer may save and
delete these keys but never read them. They are not written to settings, logs, the task
transcript, environment variables or command lines.

**Local API research** has a separate enable switch and a SearXNG URL override. An empty override
uses the agent search URL when SearXNG is the selected search backend. The section stays available
with every agent search backend so a saved research configuration can always be reviewed or turned
off. It saves through the app settings service, takes effect at the next Engine start, and makes
no connection while editing. SearXNG is the only Engine research provider. Saving an override or
enabling research records that provider explicitly. Turning research off preserves the saved
override. The Engine enforces public-address restrictions for searches and page reads.
Switching away from agent SearXNG disables local API research in the same settings update when it
was relying on that fallback URL.

## Runtime

- Session runtime preferences carry `webSearch: { backend?, useProviderSearch }` (no URL, no
  key). A Host without the field (older Host, plain CLI, ACP) means "provider search only", the
  previous behavior. Subagents and dynamic-workflow actors inherit the parent's preference and port.
- `WebSearch` is offered when either
  - the model supports built-in search and `useProviderSearch` is not false, or
  - a backend is chosen.
- Execution: with provider search allowed and supported, the provider path runs as before.
  Otherwise the tool asks the owning Host for the backend over
  `interaction/resolveWebSearchBackend` (`{ requestId, sessionId, workspace }`; the Host refuses a
  workspace that is not the runtime's own). The Host answers from its current settings:
  `{ ok: true, backend, baseUrl?, apiKey? }` or `{ ok: false, errorMessage }` (no backend chosen, no
  key saved, the credential store is unavailable). The key is held only for that request.
- Output: `results[]` of `{ title, url, snippet?, pageAge? }`, deduplicated by URL, at most 10
  (titles cut to 200 characters, snippets to 300), plus `backend` (the display name). Results
  whose host is not in `allowed_domains` or is in `blocked_domains` are dropped (a domain matches
  itself and its subdomains); Tavily and Exa also receive the lists as request parameters. The
  model-visible text lists each result as a markdown link with its age and snippet on the
  following indented lines, after a `Search backend: <name>` line, and asks the model to cite the
  links it used.
- Errors are tool errors with an English message naming the backend: missing key, HTTP status
  (401/403 "check the API key", 429 "rate limited"), timeout, unparseable response, bot check.
  Messages never include the key, the full request URL of a keyed backend or response bodies.

## Approvals and network

- `WebSearch` stays read-only, low risk and without an approval prompt: the user consented to
  sending search queries to the backend by choosing it. A `deny` rule or disallowed-tools entry for
  `WebSearch` still removes it.
- Search results are only links. Opening one is a separate `WebFetch` call with its own per-domain
  approval and egress checks.
- The user's web domain policy (`specs/web-domain-policy.md`, global and per project) removes
  results on refused domains for backends and provider search alike; the model's per-call
  `allowed_domains`/`blocked_domains` apply on top and can never widen it.
- The command sandbox network allowlist (`specs/command-sandbox.md`) governs sandboxed shell
  commands; the search request is made by the agent process, like `WebFetch`, and is not a
  sandboxed command.
- No telemetry: the only request is the search itself.

## Prompt size

`WebSearch` is part of the Compact tool set (`specs/provider-neutral-models.md`, "Prompt size")
whenever it is offered; its description is three short lines so the Compact budget test holds.

## Desktop card

The search card (`specs/conversation-actions.md`) shows the backend name next to the result
count when the output names one (`backend` in the JSON output or the `Search backend:` line), and
snippets and page ages under each result.

## Verification

- `tests/web-search-backends.test.ts`: each backend's request (URL, method, headers, body),
  parsing, deduplication and caps, domain filters, errors (HTTP status, invalid JSON, timeout,
  bot check, missing key) and that errors never contain the key; tool visibility rules; the
  DuckDuckGo spacing; the Host resolver.
- `tests/standalone-prompt-profile.test.ts` with `WebSearch` in the Compact set.
- Real app: an isolated profile with a local model, a local SearXNG-compatible fake server or
  DuckDuckGo, and a question that needs a search.
