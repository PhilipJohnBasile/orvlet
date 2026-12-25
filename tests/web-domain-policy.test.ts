// Run with: HOME=<scratch> pnpm exec tsx --test tests/web-domain-policy.test.ts
// Web domain policy (specs/web-domain-policy.md): pattern normalization and matching, the decision
// across global and project lists, the policy files (fail closed), WebFetch (refused before any
// request, cache, redirect hops), WebSearch filtering through a fake SearXNG on 127.0.0.1, the
// browser broker, and `orvlet web-domains`. No real site is contacted; HOME is a scratch folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HttpClientPort, HttpClientRequest } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import {
  evaluateWebDomainPolicy,
  normalizeWebDomainPattern,
  parseWebDomainPolicyText,
  webDomainPolicyRequestHints,
  type WebDomainPolicy,
} from "../packages/shared/src/web-domain-policy.ts";
import { loadWebDomainPolicy } from "../apps/orvlet-cli/packages/core/src/tool/web-domain-policy.ts";
import { clearWebFetchCacheForTests, webFetchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/webfetch.ts";
import { applyWebDomainPolicy, webSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch.ts";
import { formatWebSearchModelContent } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-results.ts";
import { NodeHttpClientAdapter } from "../apps/orvlet-cli/packages/adapters/src/http/index.ts";
import { BrowserSiteActivity } from "../apps/orvlet-cli/packages/core/src/permission/browser-site-activity.ts";
import { executeRequest } from "../apps/orvlet-cli/packages/bootstrap/src/app/node-repl-browser-broker.ts";
import { runWebDomainsCommand } from "../apps/orvlet-cli/packages/cli/src/web-domains-command.ts";

function policy(global?: { allow?: string[]; block?: string[] }, project?: { allow?: string[]; block?: string[] }): WebDomainPolicy {
  return {
    layers: [
      ...(global ? [{ scope: "global" as const, allowedDomains: global.allow ?? [], blockedDomains: global.block ?? [] }] : []),
      ...(project ? [{ scope: "project" as const, allowedDomains: project.allow ?? [], blockedDomains: project.block ?? [] }] : []),
    ],
  };
}

const allowed = (p: WebDomainPolicy, url: string) => evaluateWebDomainPolicy(p, url).allowed;

test("patterns are normalized: scheme, user info, port, path, trailing dot, case, IDN and IP forms", () => {
  const norm = (raw: string) => {
    const result = normalizeWebDomainPattern(raw);
    return result.ok ? result.pattern : `error: ${result.error}`;
  };
  assert.equal(norm("https://Example.COM:443/path?q=1"), "example.com");
  assert.equal(norm("user:pw@example.com"), "example.com");
  assert.equal(norm("example.com."), "example.com");
  assert.equal(norm("*.Docs.Example.org"), "*.docs.example.org");
  assert.equal(norm("bücher.de"), "xn--bcher-kva.de");
  assert.equal(norm("xn--bcher-kva.de"), "xn--bcher-kva.de");
  assert.equal(norm("203.0.113.7"), "203.0.113.7");
  assert.equal(norm("0xCB.0.113.7"), "203.0.113.7");
  assert.equal(norm("2001:DB8::1"), "[2001:db8::1]");
  assert.equal(norm("localhost"), "localhost");
  assert.match(norm(""), /^error/u);
  assert.match(norm("*"), /^error/u);
  assert.match(norm("ex*ample.com"), /^error/u);
  assert.match(norm("a b.com"), /^error/u);
  assert.match(norm("*.203.0.113.7"), /^error/u);
});

test("matching: subdomains on a label boundary, *. is subdomains only, IDN in either form", () => {
  const p = policy({ allow: ["example.com", "*.docs.org", "bücher.de"] });
  assert.equal(allowed(p, "https://example.com/"), true);
  assert.equal(allowed(p, "https://a.b.example.com/x"), true);
  assert.equal(allowed(p, "https://EXAMPLE.com./"), true);
  assert.equal(allowed(p, "https://badexample.com/"), false);
  assert.equal(allowed(p, "https://example.com.evil.net/"), false);
  assert.equal(allowed(p, "https://docs.org/"), false);
  assert.equal(allowed(p, "https://api.docs.org/"), true);
  assert.equal(allowed(p, "https://xn--bcher-kva.de/"), true);
  assert.equal(allowed(p, "https://bücher.de/"), true);
});

test("block wins across scopes, and every allow list must admit a host", () => {
  const p = policy({ allow: ["example.com"] }, { block: ["ads.example.com"] });
  assert.equal(allowed(p, "https://example.com/"), true);
  const blocked = evaluateWebDomainPolicy(p, "https://x.ads.example.com/");
  assert.equal(blocked.allowed, false);
  assert.match(blocked.allowed ? "" : blocked.message, /Blocked by the project web domain policy: x\.ads\.example\.com matches "ads\.example\.com"/u);
  // A project allow list narrows a global one; it never widens it.
  const narrowed = policy({ allow: ["example.com", "other.org"] }, { allow: ["other.org", "third.net"] });
  assert.equal(allowed(narrowed, "https://other.org/"), true);
  assert.equal(allowed(narrowed, "https://example.com/"), false);
  assert.equal(allowed(narrowed, "https://third.net/"), false);
  const message = evaluateWebDomainPolicy(narrowed, "https://third.net/");
  assert.match(message.allowed ? "" : message.message, /Not allowed by the global web domain policy: third\.net is not in allowedDomains/u);
  // Block in the global list beats an allow in the project list.
  assert.equal(allowed(policy({ block: ["example.com"] }, { allow: ["example.com"] }), "https://example.com/"), false);
  // No lists: nothing is refused.
  assert.equal(allowed(policy(), "http://203.0.113.7/"), true);
  assert.equal(allowed(policy({ allow: [], block: [] }), "http://203.0.113.7/"), true);
});

test("IP-literal and URL tricks cannot sidestep the lists", () => {
  const blockOnly = policy({ block: ["evil.net"] });
  for (const url of [
    "http://203.0.113.7/",
    "http://3405803783/", // 203.0.113.7 in decimal
    "http://0xcb.0x0.0x71.0x7/",
    "http://0313.0.0161.07/",
    "http://[2001:db8::1]/",
    "http://[::ffff:203.0.113.7]/",
  ]) {
    assert.equal(allowed(blockOnly, url), false, url);
  }
  assert.equal(allowed(blockOnly, "https://allowed.com@evil.net/"), false);
  assert.equal(allowed(blockOnly, "https://EVIL.NET./"), false);
  assert.equal(allowed(blockOnly, "https://fine.org/"), true);
  // An IP address is reachable only when an allow list names it.
  const ipAllowed = policy({ allow: ["203.0.113.7"] });
  assert.equal(allowed(ipAllowed, "http://3405803783/"), true);
  assert.equal(allowed(ipAllowed, "http://203.0.113.8/"), false);
  // Non-web URLs are left to the tool's own rules.
  assert.equal(allowed(blockOnly, "about:blank"), true);
});

test("policy files: validation, unknown keys and version refused, normalized and deduplicated", () => {
  assert.deepEqual(parseWebDomainPolicyText('{"version":1,"allowedDomains":["Example.com","example.com"],"blockedDomains":["https://ads.x.org/"]}'), {
    ok: true,
    lists: { allowedDomains: ["example.com"], blockedDomains: ["ads.x.org"] },
  });
  assert.equal(parseWebDomainPolicyText("{").ok, false);
  assert.equal(parseWebDomainPolicyText('{"allowDomains":[]}').ok, false);
  assert.equal(parseWebDomainPolicyText('{"version":2}').ok, false);
  assert.equal(parseWebDomainPolicyText('{"blockedDomains":["*"]}').ok, false);
  assert.equal(parseWebDomainPolicyText('{"blockedDomains":"x.com"}').ok, false);
  assert.deepEqual(webDomainPolicyRequestHints(policy({ allow: ["*.docs.org", "a.com"] })), { allowedDomains: ["docs.org", "a.com"] });
  assert.deepEqual(webDomainPolicyRequestHints(policy({ block: ["*.x.org", "y.org", "203.0.113.7"] })), { blockedDomains: ["y.org"] });
  assert.deepEqual(webDomainPolicyRequestHints(policy({ allow: ["a.com"] }, { allow: ["b.com"] })), {});
});

async function scratch(): Promise<{ home: string; project: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-web-domains-"));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(project, ".orvlet"), { recursive: true });
  return { home, project, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("the loader reads both files, and an invalid file fails closed", async () => {
  const dirs = await scratch();
  try {
    assert.deepEqual(await loadWebDomainPolicy({ home: dirs.home, projectFolder: dirs.project }), { layers: [] });
    await writeFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), '{"blockedDomains":["evil.net"]}');
    await writeFile(join(dirs.project, ".orvlet", "web-domains.json"), '{"allowedDomains":["example.com"]}');
    const loaded = await loadWebDomainPolicy({ home: dirs.home, projectFolder: dirs.project });
    assert.deepEqual(loaded.layers.map((layer) => layer.scope), ["global", "project"]);
    assert.equal(allowed(loaded, "https://example.com/"), true);
    assert.equal(allowed(loaded, "https://other.org/"), false);
    await writeFile(join(dirs.project, ".orvlet", "web-domains.json"), '{"allowedDomains":["exa mple.com"]}');
    const broken = await loadWebDomainPolicy({ home: dirs.home, projectFolder: dirs.project });
    assert.ok(broken.invalid);
    const decision = evaluateWebDomainPolicy(broken, "https://example.com/");
    assert.equal(decision.allowed, false);
    assert.match(decision.allowed ? "" : decision.message, /Web domain policy file .*web-domains\.json is invalid: .*Fix or remove it\./u);
  } finally {
    await dirs.cleanup();
  }
});

function fakeHttp(respond: (request: HttpClientRequest) => { status?: number; headers?: Record<string, string>; text?: string }) {
  const requests: HttpClientRequest[] = [];
  const port: HttpClientPort & { requests: HttpClientRequest[] } = {
    requests,
    async request(request) {
      requests.push(request);
      const answer = respond(request);
      const body = new TextEncoder().encode(answer.text ?? "");
      return { url: request.url, status: answer.status ?? 200, statusText: "", headers: answer.headers ?? {}, body, bytes: body.byteLength, durationMs: 1 };
    },
  };
  return port;
}

function fetchContext(httpClientPort: HttpClientPort, project: string) {
  return {
    toolCallId: "call_1",
    sessionId: "sess_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    httpClientPort,
    workingDirectory: project,
    workspaceRoot: project,
  } as never;
}

test("WebFetch refuses before any request, checks the cache and every redirect hop", async () => {
  const dirs = await scratch();
  const previousHome = process.env.HOME;
  process.env.HOME = dirs.home;
  try {
    clearWebFetchCacheForTests();
    await writeFile(join(dirs.project, ".orvlet", "web-domains.json"), '{"blockedDomains":["blocked.example"]}');
    const http = fakeHttp((request) =>
      request.url.startsWith("https://docs.example/start")
        ? { status: 302, headers: { location: "https://docs.example/next" } }
        : { text: "# Page", headers: { "content-type": "text/markdown" } },
    );
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://www.blocked.example/page", prompt: "summarize" }, fetchContext(http, dirs.project)),
      /Blocked by the project web domain policy: www\.blocked\.example matches "blocked\.example"/u,
    );
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://3405803783/", prompt: "x" }, fetchContext(http, dirs.project)),
      /IP address/u,
    );
    assert.equal(http.requests.length, 0, "no request for a refused URL");
    // An allowed host is fetched (the prompt step then needs a model, which this test does not give).
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://docs.example/start", prompt: "x" }, fetchContext(http, dirs.project)),
      /Model is not configured/u,
    );
    assert.deepEqual(http.requests.map((request) => request.url), ["https://docs.example/start", "https://docs.example/next"]);
    // After the list changes, the cached page is refused too.
    await writeFile(join(dirs.project, ".orvlet", "web-domains.json"), '{"allowedDomains":["other.example"]}');
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://docs.example/start", prompt: "x" }, fetchContext(http, dirs.project)),
      /Not allowed by the project web domain policy: docs\.example/u,
    );
    // A same-host redirect hop is checked before it is requested.
    clearWebFetchCacheForTests();
    await writeFile(
      join(dirs.project, ".orvlet", "web-domains.json"),
      '{"allowedDomains":["docs.example"],"blockedDomains":["deep.docs.example"]}',
    );
    const redirecting = fakeHttp(() => ({ status: 302, headers: { location: "https://deep.docs.example/x" } }));
    const output = (await webFetchToolEntry.handler({ url: "https://docs.example/a", prompt: "x" }, fetchContext(redirecting, dirs.project))) as { result: string };
    // A cross-host redirect is returned to the model (never followed); its follow-up call is refused.
    assert.match(output.result, /REDIRECT DETECTED/u);
    assert.deepEqual(redirecting.requests.map((request) => request.url), ["https://docs.example/a"]);
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://deep.docs.example/x", prompt: "x" }, fetchContext(redirecting, dirs.project)),
      /Blocked by the project web domain policy/u,
    );
    // An invalid policy file refuses every fetch.
    await writeFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), "not json");
    await assert.rejects(
      webFetchToolEntry.handler({ url: "https://docs.example/a", prompt: "x" }, fetchContext(redirecting, dirs.project)),
      /Fix or remove it/u,
    );
  } finally {
    process.env.HOME = previousHome;
    clearWebFetchCacheForTests();
    await dirs.cleanup();
  }
});

test("WebSearch drops refused results from a fake SearXNG on 127.0.0.1 and says so", async () => {
  const dirs = await scratch();
  const previousHome = process.env.HOME;
  process.env.HOME = dirs.home;
  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        results: [
          { url: "https://nodejs.org/en", title: "Node.js", content: "LTS" },
          { url: "https://spam.nodejs.org/buy", title: "Spam", content: "x" },
          { url: "https://example.net/", title: "Elsewhere", content: "y" },
          { url: "http://203.0.113.9/", title: "Bare IP", content: "z" },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await writeFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), '{"allowedDomains":["nodejs.org","example.net"]}');
    await writeFile(join(dirs.project, ".orvlet", "web-domains.json"), '{"blockedDomains":["spam.nodejs.org","example.net"]}');
    const output = await webSearchToolEntry.handler(
      { query: "node lts" },
      {
        toolCallId: "call_1",
        sessionId: "sess_1",
        traceId: "trace_1",
        workspaceRoot: dirs.project,
        workingDirectory: dirs.project,
        model: { properties: { supportsNativeWebSearch: false } },
        httpClientPort: new NodeHttpClientAdapter({ env: {} }),
        webSearchPreference: { backend: "searxng", useProviderSearch: true },
        webSearchBackendPort: { resolve: async () => ({ backend: "searxng", baseUrl: `http://127.0.0.1:${port}` }) },
      } as never,
    );
    const data = output as { results: Array<{ url: string }>; domainPolicyRemoved?: number };
    assert.deepEqual(data.results.map((result) => result.url), ["https://nodejs.org/en"]);
    // The bare IP is already dropped by the allow-list hint the backend filter received.
    assert.equal(data.domainPolicyRemoved, 2);
    assert.match(formatWebSearchModelContent(output), /2 results were removed by the web domain policy\./u);
  } finally {
    process.env.HOME = previousHome;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dirs.cleanup();
  }
});

test("provider search output: refused links removed and the written summary dropped", () => {
  const filtered = applyWebDomainPolicy(
    {
      query: "q",
      results: [{ url: "https://good.org/a" }, { url: "https://bad.org/b" }],
      sources: [{ url: "https://good.org/a" }, { url: "https://bad.org/b" }],
      summary: "According to https://bad.org/b ...",
      durationMs: 1,
    },
    policy({ block: ["bad.org"] }),
  );
  assert.deepEqual(filtered.results, [{ url: "https://good.org/a" }]);
  assert.deepEqual(filtered.sources, [{ url: "https://good.org/a" }]);
  assert.equal(filtered.summary, undefined);
  assert.equal(filtered.domainPolicyRemoved, 1);
  // Without a policy nothing changes.
  const untouched = { query: "q", results: [], sources: [], summary: "s", durationMs: 1 };
  assert.deepEqual(applyWebDomainPolicy(untouched, policy()), untouched);
});

test("the browser broker refuses a navigation and blanks a tab the agent moved to a refused host", async () => {
  const activity = new BrowserSiteActivity();
  activity.recordProjectFolder("sess_1", "/projects/demo");
  const executed: Array<Record<string, unknown>> = [];
  let redirectTo: string | undefined;
  const port = {
    list: async () => [],
    execute: async (input: { command: Record<string, unknown> }) => {
      executed.push(input.command);
      if (input.command.method === "navigate") {
        const url = String(input.command.url);
        return { ok: true, elapsedMs: 0, meta: { currentUrl: url === "about:blank" ? url : (redirectTo ?? url), tabId: "tab_1" } };
      }
      return { ok: true, elapsedMs: 0, state: { url: "https://docs.example/", title: "", canGoBack: false, canGoForward: false } };
    },
  };
  const folders: Array<string | undefined> = [];
  const loadPolicy = async (folder: string | undefined) => {
    folders.push(folder);
    return policy(undefined, { block: ["tracker.example"] });
  };
  const run = (command: Record<string, unknown>) =>
    executeRequest(
      { id: crypto.randomUUID(), op: "execute", runtimeScope: "main", token: "x".repeat(64), sessionId: "sess_1", browserId: "iab", browserGeneration: 0, command } as never,
      port as never,
      new AbortController().signal,
      activity,
      { sessionId: "sess_1" },
      loadPolicy,
    );
  await assert.rejects(run({ method: "navigate", url: "https://ads.tracker.example/" }), /Blocked by the project web domain policy/u);
  assert.equal(executed.length, 0, "the refused navigation never reached the browser");
  assert.deepEqual(folders, ["/projects/demo"]);
  await run({ method: "navigate", url: "https://docs.example/" });
  redirectTo = "https://tracker.example/landing";
  await assert.rejects(run({ method: "navigate", url: "https://docs.example/go" }), /Blocked by the project web domain policy: tracker\.example/u);
  assert.deepEqual(executed.slice(-1), [{ method: "navigate", url: "about:blank", tabId: "tab_1" }]);
});

test("orvlet web-domains edits, lists and checks the lists in a scratch HOME", async () => {
  const dirs = await scratch();
  const out: string[] = [];
  const err: string[] = [];
  const context = (argv: string[]) => ({
    argv,
    stdout: { write: (text: string) => out.push(text) } as never,
    stderr: { write: (text: string) => err.push(text) } as never,
    env: { HOME: dirs.home },
    cwd: dirs.project,
  });
  try {
    assert.equal(await runWebDomainsCommand(context(["block", "https://Ads.Example.com/x", "evil.net"])), 0);
    assert.equal(await runWebDomainsCommand(context(["allow", "--project", "bücher.de", "*.docs.org"])), 0);
    assert.equal(await runWebDomainsCommand(context(["allow", "exa mple.com"])), 1);
    assert.deepEqual(JSON.parse(await readFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), "utf8")), {
      version: 1,
      allowedDomains: [],
      blockedDomains: ["ads.example.com", "evil.net"],
    });
    assert.deepEqual(JSON.parse(await readFile(join(dirs.project, ".orvlet", "web-domains.json"), "utf8")).allowedDomains, [
      "xn--bcher-kva.de",
      "*.docs.org",
    ]);
    out.length = 0;
    assert.equal(await runWebDomainsCommand(context(["check", "https://api.docs.org/"])), 0);
    assert.equal(await runWebDomainsCommand(context(["check", "https://evil.net/"])), 1);
    assert.match(out.join(""), /^allowed\nBlocked by the global web domain policy: evil\.net matches "evil\.net"\.\n$/u);
    assert.equal(await runWebDomainsCommand(context(["remove", "evil.net"])), 0);
    out.length = 0;
    assert.equal(await runWebDomainsCommand(context(["list", "--json"])), 0);
    const listed = JSON.parse(out.join(""));
    assert.deepEqual(listed.global.blockedDomains, ["ads.example.com"]);
    assert.deepEqual(listed.project.allowedDomains, ["xn--bcher-kva.de", "*.docs.org"]);
    // An invalid file is reported and left unchanged.
    await writeFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), "{broken");
    assert.equal(await runWebDomainsCommand(context(["block", "x.org"])), 1);
    assert.equal(await readFile(join(dirs.home, ".orvlet", "cli", "web-domains.json"), "utf8"), "{broken");
    assert.match(err.join(""), /is invalid: .*Orvlet did not change it\./u);
  } finally {
    await dirs.cleanup();
  }
});
