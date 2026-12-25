// Provider-independent web search (specs/web-search.md): backend requests and parsing with fake
// HTTP, the tool's routing and visibility, the Host resolver, the renderer credential guard and the
// desktop card parser. No real search service is contacted.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createHttpClientError,
  type HttpClientPort,
  type HttpClientRequest,
  type HttpClientResponse,
} from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import {
  DUCKDUCKGO_MIN_INTERVAL_MS,
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_SNIPPET_MAX_CHARS,
  buildBackendRequest,
  normalizeResults,
  reserveDuckDuckGoSlot,
  resetDuckDuckGoSpacingForTests,
  searchWithBackend,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-backends.ts";
import { parseDuckDuckGoHtml } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-duckduckgo.ts";
import {
  formatWebSearchModelContent,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-results.ts";
import { webSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch.ts";
import { isWebSearchOffered } from "../apps/orvlet-cli/packages/core/src/runtime/methods/config.ts";
import { COMPACT_PROFILE_TOOL_NAMES } from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import { NodeHttpClientAdapter } from "../apps/orvlet-cli/packages/adapters/src/http/index.ts";
import {
  appSettingsSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import {
  resolveWebSearchBackendForRequest,
  validateWebSearchBaseUrl,
  webSearchCredentialKey,
  webSearchRuntimePreferenceFromSettings,
} from "../packages/shared/src/web-search.ts";
import { orvletSessionRuntimePreferencesResultSchema } from "../packages/shared/src/orvlet-protocol/index.ts";
import { createRendererCredentialService } from "../packages/services/src/credential/credentialService.ts";
import { parseWebSearchOutput } from "../packages/ui/src/ToolCallBlocks/renderers/webResults.ts";

const SECRET = "sk-synthetic-web-search-key-123";

function fakeHttp(
  respond: (request: HttpClientRequest) => Partial<HttpClientResponse> & { text?: string },
): HttpClientPort & { requests: HttpClientRequest[] } {
  const requests: HttpClientRequest[] = [];
  return {
    requests,
    async request(request) {
      requests.push(request);
      const answer = respond(request);
      const body = new TextEncoder().encode(answer.text ?? "");
      return {
        url: request.url,
        status: answer.status ?? 200,
        statusText: "",
        headers: answer.headers ?? {},
        body,
        bytes: body.byteLength,
        durationMs: 1,
      };
    },
  };
}

function bodyJson(request: HttpClientRequest): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>;
}

async function rejectsWithout(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, new RegExp(SECRET));
    return true;
  });
}

test("SearXNG: GET /search with format=json, no public-egress policy, results normalized", async () => {
  const http = fakeHttp(() => ({
    text: JSON.stringify({
      results: [
        { url: "https://nodejs.org/en/about/previous-releases", title: "Node.js <b>Releases</b>", content: "Node.js 24 is the Active LTS &amp; more", publishedDate: "2026-09-01T10:00:00Z" },
        { url: "https://www.nodejs.org/en/about/previous-releases/", title: "duplicate", content: "x" },
        { url: "javascript:alert(1)", title: "not a web url" },
      ],
    }),
  }));
  const result = await searchWithBackend({
    query: "latest Node.js LTS",
    config: { backend: "searxng", baseUrl: "http://127.0.0.1:8888/searx" },
    http,
  });
  const request = http.requests[0]!;
  const url = new URL(request.url);
  assert.equal(url.origin + url.pathname, "http://127.0.0.1:8888/searx/search");
  assert.equal(url.searchParams.get("q"), "latest Node.js LTS");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(request.method, "GET");
  assert.equal(request.egressPolicy, undefined);
  assert.equal(request.redirect, "manual");
  assert.equal(request.timeoutMs, 15_000);
  assert.equal(result.backendLabel, "SearXNG");
  assert.deepEqual(result.results, [
    {
      url: "https://nodejs.org/en/about/previous-releases",
      title: "Node.js Releases",
      snippet: "Node.js 24 is the Active LTS & more",
      pageAge: "2026-09-01",
    },
  ]);
});

test("SearXNG: 403 explains the JSON format; invalid JSON and wrong shape are errors", async () => {
  const config = { backend: "searxng" as const, baseUrl: "http://127.0.0.1:8888" };
  await rejectsWithout(
    searchWithBackend({ query: "q", config, http: fakeHttp(() => ({ status: 403, text: "Forbidden" })) }),
    /JSON format/,
  );
  await rejectsWithout(
    searchWithBackend({ query: "q", config, http: fakeHttp(() => ({ text: "<html>" })) }),
    /not JSON/,
  );
  await rejectsWithout(
    searchWithBackend({ query: "q", config, http: fakeHttp(() => ({ text: "{}" })) }),
    /unexpected response/,
  );
  await rejectsWithout(
    searchWithBackend({ query: "q", config: { backend: "searxng" }, http: fakeHttp(() => ({ text: "{}" })) }),
    /has no URL/,
  );
});

test("Brave: key only in the header, public egress, description and age parsed", async () => {
  const http = fakeHttp(() => ({
    text: JSON.stringify({
      web: {
        results: [
          { url: "https://nodejs.org/", title: "Node.js", description: "Run <strong>JavaScript</strong> everywhere", age: "3 days ago" },
        ],
      },
    }),
  }));
  const result = await searchWithBackend({ query: "node lts", config: { backend: "brave", apiKey: SECRET }, http });
  const request = http.requests[0]!;
  assert.ok(request.url.startsWith("https://api.search.brave.com/res/v1/web/search?"));
  assert.doesNotMatch(request.url, new RegExp(SECRET));
  assert.equal(request.headers?.["X-Subscription-Token"], SECRET);
  assert.equal(request.egressPolicy, "public");
  assert.deepEqual(result.results, [
    { url: "https://nodejs.org/", title: "Node.js", snippet: "Run JavaScript everywhere", pageAge: "3 days ago" },
  ]);
  // No web results: an empty list, not an error.
  const empty = await searchWithBackend({
    query: "zzz",
    config: { backend: "brave", apiKey: SECRET },
    http: fakeHttp(() => ({ text: JSON.stringify({ type: "search" }) })),
  });
  assert.deepEqual(empty.results, []);
});

test("keyed backends: missing key fails before any request; 401/429 are explained without the key", async () => {
  for (const backend of ["brave", "tavily", "exa", "kagi"] as const) {
    const http = fakeHttp(() => ({ text: "{}" }));
    await rejectsWithout(searchWithBackend({ query: "q", config: { backend }, http }), /No API key is saved/);
    assert.equal(http.requests.length, 0, backend);
    await rejectsWithout(
      searchWithBackend({
        query: "q",
        config: { backend, apiKey: SECRET },
        http: fakeHttp(() => ({ status: 401, text: `{"error":"bad key ${SECRET}"}` })),
      }),
      /check the API key/,
    );
    await rejectsWithout(
      searchWithBackend({
        query: "q",
        config: { backend, apiKey: SECRET },
        http: fakeHttp(() => ({ status: 429, text: "" })),
      }),
      /rate limiting/,
    );
  }
});

test("Tavily and Exa: JSON POST with the domain lists; results parsed", async () => {
  const tavilyHttp = fakeHttp(() => ({
    text: JSON.stringify({
      results: [{ title: "Releases", url: "https://nodejs.org/en/about/releases", content: "LTS schedule", published_date: "2026-08-02" }],
    }),
  }));
  const tavily = await searchWithBackend({
    query: "node",
    allowedDomains: ["nodejs.org"],
    config: { backend: "tavily", apiKey: SECRET },
    http: tavilyHttp,
  });
  const tavilyRequest = tavilyHttp.requests[0]!;
  assert.equal(tavilyRequest.url, "https://api.tavily.com/search");
  assert.equal(tavilyRequest.method, "POST");
  assert.equal(tavilyRequest.headers?.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(bodyJson(tavilyRequest).include_domains, ["nodejs.org"]);
  assert.equal(JSON.stringify(bodyJson(tavilyRequest)).includes(SECRET), false);
  assert.equal(tavily.results[0]?.snippet, "LTS schedule");
  assert.equal(tavily.results[0]?.pageAge, "2026-08-02");

  const exaHttp = fakeHttp(() => ({
    text: JSON.stringify({
      results: [{ title: "Node", url: "https://nodejs.org/", publishedDate: "2026-07-01T00:00:00.000Z", highlights: ["Node.js 24", "is LTS"] }],
    }),
  }));
  const exa = await searchWithBackend({
    query: "node",
    blockedDomains: ["example.com"],
    config: { backend: "exa", apiKey: SECRET },
    http: exaHttp,
  });
  const exaRequest = exaHttp.requests[0]!;
  assert.equal(exaRequest.url, "https://api.exa.ai/search");
  assert.equal(exaRequest.headers?.["x-api-key"], SECRET);
  assert.deepEqual(bodyJson(exaRequest).excludeDomains, ["example.com"]);
  assert.deepEqual(exa.results, [
    { url: "https://nodejs.org/", title: "Node", snippet: "Node.js 24 is LTS", pageAge: "2026-07-01" },
  ]);
});

test("Kagi: v1 search bucket and the older flat list are both read", async () => {
  const http = fakeHttp(() => ({
    text: JSON.stringify({ data: { search: [{ url: "https://nodejs.org/", title: "Node", snippet: "s", time: "2026-09-20" }], related_search: [{ title: "x" }] } }),
  }));
  const v1 = await searchWithBackend({ query: "node", config: { backend: "kagi", apiKey: SECRET }, http });
  assert.equal(http.requests[0]!.url, "https://kagi.com/api/v1/search");
  assert.equal(http.requests[0]!.headers?.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(bodyJson(http.requests[0]!), { query: "node", workflow: "search", limit: 10 });
  assert.deepEqual(v1.results, [{ url: "https://nodejs.org/", title: "Node", snippet: "s", pageAge: "2026-09-20" }]);
  const v0 = await searchWithBackend({
    query: "node",
    config: { backend: "kagi", apiKey: SECRET },
    http: fakeHttp(() => ({ text: JSON.stringify({ data: [{ t: 0, url: "https://a.example/", title: "A" }, { t: 1, list: ["b"] }] }) })),
  });
  assert.deepEqual(v0.results, [{ url: "https://a.example/", title: "A" }]);
});

const DDG_HTML = `
<div class="result results_links results_links_deep result--ad">
  <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x">Ad</a>
</div>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fabout%2Fprevious-releases&amp;rut=abc">Node.js &#8212; <b>Releases</b></a></h2>
    <div class="result__extras"><div class="result__extras__url"><a class="result__url" href="x">nodejs.org</a><span>&nbsp; &nbsp; 2026-09-10T08:00:00.0000000</span></div></div>
    <a class="result__snippet" href="x">Node.js 24 &quot;Krypton&quot; is the <b>Active LTS</b>.</a>
  </div>
</div>
<div class="result results_links results_links_deep web-result ">
  <a class="result__a" href="https://github.com/nodejs/release">nodejs/release</a>
</div>
<div class="nav-link"><form><input name="s" value="10"></form></div>`;

test("DuckDuckGo: HTML parsed, ads skipped, redirect links unwrapped, form POST", async () => {
  const parsed = parseDuckDuckGoHtml(DDG_HTML);
  assert.equal(parsed.length, 2);
  resetDuckDuckGoSpacingForTests();
  const http = fakeHttp(() => ({ text: DDG_HTML }));
  const result = await searchWithBackend({ query: "node lts", config: { backend: "duckduckgo" }, http });
  const request = http.requests[0]!;
  assert.equal(request.url, "https://html.duckduckgo.com/html/");
  assert.equal(request.method, "POST");
  assert.equal(new TextDecoder().decode(request.body), "q=node+lts");
  assert.equal(request.egressPolicy, "public");
  assert.equal(result.backendLabel, "DuckDuckGo (HTML page)");
  assert.deepEqual(result.results, [
    {
      url: "https://nodejs.org/en/about/previous-releases",
      title: "Node.js — Releases",
      snippet: 'Node.js 24 "Krypton" is the Active LTS .',
      pageAge: "2026-09-10",
    },
    { url: "https://github.com/nodejs/release", title: "nodejs/release" },
  ]);
});

test("DuckDuckGo: a bot check or 202/429 is reported, never retried", async () => {
  for (const answer of [
    { status: 200, text: '<div class="anomaly-modal">' },
    { status: 202, text: "" },
    { status: 429, text: "" },
  ]) {
    resetDuckDuckGoSpacingForTests();
    const http = fakeHttp(() => answer);
    await rejectsWithout(
      searchWithBackend({ query: "q", config: { backend: "duckduckgo" }, http }),
      /DuckDuckGo refused the automated request/,
    );
    assert.equal(http.requests.length, 1);
  }
});

test("DuckDuckGo: requests of one process are spaced by at least 2 seconds", () => {
  resetDuckDuckGoSpacingForTests();
  assert.equal(reserveDuckDuckGoSlot(10_000), 0);
  assert.equal(reserveDuckDuckGoSlot(10_500), DUCKDUCKGO_MIN_INTERVAL_MS - 500);
  assert.equal(reserveDuckDuckGoSlot(10_500), 2 * DUCKDUCKGO_MIN_INTERVAL_MS - 500);
  assert.equal(reserveDuckDuckGoSlot(60_000), 0);
  resetDuckDuckGoSpacingForTests();
});

test("timeouts, network errors and redirects become English errors without the key", async () => {
  const timeoutHttp: HttpClientPort = {
    async request(request) {
      throw createHttpClientError({ code: "timeout", url: request.url, message: "HTTP request timed out after 15000ms" });
    },
  };
  await rejectsWithout(
    searchWithBackend({ query: "q", config: { backend: "tavily", apiKey: SECRET }, http: timeoutHttp }),
    /Tavily did not answer within 15 seconds/,
  );
  const networkHttp: HttpClientPort = {
    async request(request) {
      throw createHttpClientError({ code: "network_error", url: request.url, message: "connect ECONNREFUSED 127.0.0.1:8888" });
    },
  };
  await rejectsWithout(
    searchWithBackend({ query: "q", config: { backend: "searxng", baseUrl: "http://127.0.0.1:8888" }, http: networkHttp }),
    /SearXNG could not be reached: connect ECONNREFUSED/,
  );
  await rejectsWithout(
    searchWithBackend({
      query: "q",
      config: { backend: "searxng", baseUrl: "http://127.0.0.1:8888" },
      http: fakeHttp(() => ({ status: 302, headers: { location: "https://elsewhere.example" } })),
    }),
    /redirect/,
  );
});

test("results are capped, deduplicated, trimmed and filtered by domain", () => {
  const raw = Array.from({ length: 30 }, (_, index) => ({
    url: `https://site${index % 15}.example.com/page`,
    title: "t".repeat(400),
    snippet: `${"word ".repeat(200)}`,
  }));
  const results = normalizeResults(raw);
  assert.equal(results.length, WEB_SEARCH_MAX_RESULTS);
  assert.equal(new Set(results.map((item) => item.url)).size, results.length);
  for (const item of results) {
    assert.ok((item.title ?? "").length <= 200);
    assert.ok((item.snippet ?? "").length <= WEB_SEARCH_SNIPPET_MAX_CHARS);
  }
  const domains = [
    { url: "https://docs.nodejs.org/a" },
    { url: "https://nodejs.org/b" },
    { url: "https://evilnodejs.org/c" },
    { url: "https://example.com/d" },
  ];
  assert.deepEqual(
    normalizeResults(domains, ["nodejs.org"]).map((item) => item.url),
    ["https://docs.nodejs.org/a", "https://nodejs.org/b"],
  );
  assert.deepEqual(
    normalizeResults(domains, undefined, ["*.nodejs.org", "https://example.com/"]).map((item) => item.url),
    ["https://evilnodejs.org/c"],
  );
});

test("a real HTTP round trip through the agent's HTTP client to a local SearXNG-compatible server", async () => {
  const seen: string[] = [];
  const server = http.createServer((request, response) => {
    seen.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ results: [{ url: "https://nodejs.org/", title: "Node.js", content: "Node.js 24 LTS" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const result = await searchWithBackend({
      query: "node lts",
      config: { backend: "searxng", baseUrl: `http://127.0.0.1:${port}` },
      http: new NodeHttpClientAdapter({ env: {} }),
    });
    assert.deepEqual(seen, ["/search?q=node+lts&format=json"]);
    assert.equal(result.results[0]?.snippet, "Node.js 24 LTS");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function model(supportsNativeWebSearch: boolean) {
  return { properties: { supportsNativeWebSearch } } as never;
}

test("WebSearch is offered with provider search or a chosen backend", () => {
  assert.equal(isWebSearchOffered(model(true), undefined), true);
  assert.equal(isWebSearchOffered(model(false), undefined), false);
  assert.equal(isWebSearchOffered(model(false), { useProviderSearch: true }), false);
  assert.equal(isWebSearchOffered(model(false), { backend: "searxng", useProviderSearch: true }), true);
  assert.equal(isWebSearchOffered(model(true), { useProviderSearch: false }), false);
  assert.equal(isWebSearchOffered(model(true), { backend: "brave", useProviderSearch: false }), true);
  assert.ok(COMPACT_PROFILE_TOOL_NAMES.has("WebSearch"));
});

function toolContext(overrides: Record<string, unknown>) {
  return {
    toolCallId: "call_1",
    sessionId: "sess_1",
    traceId: "trace_1",
    model: model(false),
    ...overrides,
  } as never;
}

test("the tool uses the configured backend when provider search is not used", async () => {
  resetDuckDuckGoSpacingForTests();
  const fetches = fakeHttp(() => ({ text: JSON.stringify({ results: [{ url: "https://nodejs.org/", title: "Node.js", content: "LTS" }] }) }));
  const resolved: string[] = [];
  const output = await webSearchToolEntry.handler(
    { query: "node lts" },
    toolContext({
      httpClientPort: fetches,
      webSearchPreference: { backend: "searxng", useProviderSearch: true },
      webSearchBackendPort: {
        async resolve(input: { sessionId: string }) {
          resolved.push(input.sessionId);
          return { backend: "searxng", baseUrl: "http://127.0.0.1:9" };
        },
      },
    }),
  );
  assert.deepEqual(resolved, ["sess_1"]);
  assert.equal((output as { backend?: string }).backend, "SearXNG");
  const text = formatWebSearchModelContent(output);
  assert.match(text, /^Web search results for query: "node lts"$/m);
  assert.match(text, /^Search backend: SearXNG$/m);
  assert.match(text, /^- \[Node\.js\]\(https:\/\/nodejs\.org\/\)\n {2}LTS$/m);
  // The desktop card reads the same text back, with the backend and snippet.
  const view = parseWebSearchOutput({ query: "node lts" }, text);
  assert.equal(view?.backend, "SearXNG");
  assert.deepEqual(view?.results, [{ url: "https://nodejs.org/", title: "Node.js", host: "nodejs.org", snippet: "LTS" }]);
  assert.equal(parseWebSearchOutput({}, output)?.backend, "SearXNG");
});

test("the tool explains a missing backend port or Host answer", async () => {
  await assert.rejects(
    webSearchToolEntry.handler({ query: "node" }, toolContext({ httpClientPort: fakeHttp(() => ({})) })),
    /Settings > Web search/,
  );
  const { WebSearchBackendUnavailableError } = await import("../apps/orvlet-cli/packages/contracts/src/index.ts");
  await assert.rejects(
    webSearchToolEntry.handler(
      { query: "node" },
      toolContext({
        httpClientPort: fakeHttp(() => ({})),
        webSearchBackendPort: {
          async resolve() {
            throw new WebSearchBackendUnavailableError("No API key is saved for Brave Search. Add one in Settings > Web search.");
          },
        },
      }),
    ),
    /No API key is saved for Brave Search/,
  );
});

test("the Host resolver answers from settings and the credential store", async () => {
  const loads: string[] = [];
  const loadCredential = async (key: string) => {
    loads.push(key);
    return key === webSearchCredentialKey("brave") ? ` ${SECRET} ` : null;
  };
  assert.deepEqual(await resolveWebSearchBackendForRequest({ settings: undefined, loadCredential }), {
    ok: false,
    errorMessage: "No web search backend is configured. Choose one in Settings > Web search.",
  });
  assert.deepEqual(
    await resolveWebSearchBackendForRequest({ settings: { backend: "brave" }, loadCredential }),
    { ok: true, backend: "brave", apiKey: SECRET },
  );
  const missing = await resolveWebSearchBackendForRequest({ settings: { backend: "exa" }, loadCredential });
  assert.equal(missing.ok, false);
  assert.match(!missing.ok ? missing.errorMessage : "", /No API key is saved for Exa/);
  const failing = await resolveWebSearchBackendForRequest({
    settings: { backend: "kagi" },
    loadCredential: async () => {
      throw new Error(`store broken ${SECRET}`);
    },
  });
  assert.equal(failing.ok, false);
  assert.doesNotMatch(JSON.stringify(failing), new RegExp(SECRET));
  assert.deepEqual(
    await resolveWebSearchBackendForRequest({
      settings: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888" },
      loadCredential,
    }),
    { ok: true, backend: "searxng", baseUrl: "http://127.0.0.1:8888" },
  );
  assert.deepEqual(await resolveWebSearchBackendForRequest({ settings: { backend: "duckduckgo" }, loadCredential }), {
    ok: true,
    backend: "duckduckgo",
  });
  assert.deepEqual(loads, ["web-search:brave", "web-search:exa"]);
});

test("settings: no backend by default, field-by-field recovery, runtime preference without secrets", () => {
  assert.equal(appSettingsSchema.parse({}).webSearch, undefined);
  const recovered = appSettingsSchema.parse({
    webSearch: { backend: "unknown", searxngUrl: "http://user:pw@host", useProviderSearch: false, savedKeys: ["brave"] },
    memoryEnabled: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.webSearch)), { useProviderSearch: false, savedKeys: ["brave"] });
  assert.equal(recovered.memoryEnabled, true);
  assert.deepEqual(webSearchRuntimePreferenceFromSettings(undefined), { useProviderSearch: true });
  assert.deepEqual(
    webSearchRuntimePreferenceFromSettings({ backend: "kagi", searxngUrl: "http://x", savedKeys: ["kagi"] }),
    { backend: "kagi", useProviderSearch: true },
  );
  assert.equal(
    orvletSessionRuntimePreferencesResultSchema.safeParse({
      nativeSearchEnhancementsEnabled: true,
      webSearch: { backend: "kagi", useProviderSearch: true, apiKey: SECRET },
    }).success,
    false,
  );
  assert.equal(validateWebSearchBaseUrl("http://127.0.0.1:8888"), undefined);
  assert.match(validateWebSearchBaseUrl("http://host/?api_key=1") ?? "", /credentials/);
  assert.match(validateWebSearchBaseUrl("ftp://host") ?? "", /http or https/);
});

test("the renderer may save and delete web search keys but never read them", async () => {
  const calls: string[] = [];
  const service = createRendererCredentialService({
    load: async (key) => { calls.push(`load ${key}`); return SECRET; },
    save: async (key) => { calls.push(`save ${key}`); },
    delete: async (key) => { calls.push(`delete ${key}`); },
  });
  await assert.rejects(service.load("web-search:brave"), /private/);
  await service.save("web-search:brave", SECRET);
  await service.delete("web-search:brave");
  assert.deepEqual(calls, ["save web-search:brave", "delete web-search:brave"]);
});

test("backend requests never put a key in the URL", () => {
  for (const backend of ["brave", "tavily", "exa", "kagi"] as const) {
    const request = buildBackendRequest({ query: "q", config: { backend, apiKey: SECRET } });
    assert.doesNotMatch(request.url, new RegExp(SECRET), backend);
    assert.equal(request.redirect, "manual");
  }
});
