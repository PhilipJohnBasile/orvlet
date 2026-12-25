// Run with: pnpm exec tsx --test tests/research-triangulation-workflow.test.ts
// /research end to end (specs/source-triangulation.md): the shipped `deep-research` template, with
// only its QUESTION filled in, runs as a real dynamic workflow through the protocol agent (fake
// desktop Host, scripted model on 127.0.0.1, isolated home). The researchers' WebSearch calls go to
// a SearXNG-compatible server on 127.0.0.1 that the Host names through
// interaction/resolveWebSearchBackend. A deliberately lenient checker marks claims "supported" that
// have one site (two subdomains of one domain count as one), a primary source, or an invented URL; the script's own triangulation step must
// downgrade them before the writer sees them, and the run's result counts the enforced labels. A
// researcher that cites an unfetched URL or a quote that is not on the page is caught by the
// script's WebFetch receipts (web.fetchReceipts()) and the claim is dropped. A researcher that ends
// its ask without submit_result (as real models did, row 1140) is asked once more to submit what it
// has; one that still does not submit costs only its own query, not the run.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { clearWebFetchCacheForTests } from "../apps/orvlet-cli/packages/core/src/tool/handlers/webfetch.ts";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
// Capability selection (row 317) appends a "Selected for this request" reminder as the last user
// message; it is context for the model, not a new prompt, so the scripted model ignores it.
const messages = (body: Body) =>
  ((body.messages as Array<{ role: string; content?: unknown }>) ?? []).filter(
    (message) => !(message.role === "user" && String(message.content).startsWith("<system-reminder>\nSelected for this request")),
  );
const lastMessage = (body: Body) => JSON.stringify(messages(body).at(-1) ?? {});
const firstUser = (body: Body) => JSON.stringify(messages(body).filter((message) => message.role === "user").slice(0, 2));

const QUESTION = "How fast and how licensed is the Example engine?";
const QUERIES = ["example engine speed", "example engine license", "example engine release", "example engine history"];
// The speed researcher ends its first ask with text instead of submit_result (and again after the
// runtime's nudge); the history researcher never submits at all.
const LATE_SUBMITTER = "example engine speed";
const NEVER_SUBMITS = "example engine history";
// Search returns generic snippets. Facts come only from the WebFetch response bodies below.
const RESULTS: Record<string, Array<{ url: string; title: string; content: string }>> = {
  "example engine speed": [
    { url: "https://alpha.example/speed", title: "Alpha review", content: "Search snippet only." },
    { url: "https://www.beta.example/speed", title: "Beta benchmark", content: "Search snippet only." },
  ],
  "example engine license": [
    { url: "https://alpha.example/license", title: "Alpha on licensing", content: "Search snippet only." },
    { url: "https://news.alpha.example/license", title: "Alpha news on licensing", content: "Search snippet only." },
    { url: "https://docs.example/license", title: "Official docs", content: "Search snippet only." },
  ],
  "example engine release": [
    { url: "https://beta.example/release", title: "Beta news", content: "Search snippet only." },
    { url: "https://gamma.example/release", title: "Gamma news", content: "Search snippet only." },
  ],
  "example engine history": [],
};
const PAGE_CONTENT: Record<string, string> = {
  "https://alpha.example/speed": "The Example engine renders 90 frames per second in the benchmark.",
  "https://www.beta.example/speed": "Our independent benchmark measured 90 frames per second.",
  "https://alpha.example/license": "Alpha states that the Example engine uses the MIT License.",
  "https://news.alpha.example/license": "Alpha reports that the Example engine is licensed under MIT.",
  "https://docs.example/license": "Official Example engine docs state License: MIT.",
  "https://beta.example/release": "Beta reports Example engine release year: 2024.",
  "https://gamma.example/release": "Gamma reports Example engine release year: 2025.",
};

async function researchTemplate(): Promise<string> {
  // Row 1140 mutation runs point this at a mutated copy of the skill; unset, the shipped skill runs.
  const skill = await readFile(
    process.env.ORVLET_DEEP_RESEARCH_SKILL ??
      join(import.meta.dirname, "../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/deep-research/SKILL.md"),
    "utf8",
  );
  const block = /<!-- compile -->\n```ts\n([\s\S]*?)\n```/u.exec(skill)?.[1];
  assert.ok(block, "the skill ships one template");
  const adapted = block.replace(
    `const QUESTION = "Put the user's question here, in their words.";`,
    `const QUESTION = ${JSON.stringify(QUESTION)};`,
  );
  assert.notEqual(adapted, block, "only the question is adapted");
  return adapted;
}

test("/research names a URL's site the way a URL parser reads its host", async () => {
  // The template's own siteOf, taken from the shipped skill (the workflow above runs it too).
  const template = await researchTemplate();
  const source = /const siteOf = \(url: string\) => \{[\s\S]*?\n\};/u.exec(template)?.[0];
  assert.ok(source, "the template defines siteOf");
  const siteOf = new Function(`${source.replace("(url: string)", "(url)")}\nreturn siteOf;`)() as (url: string) => string | null;
  assert.equal(siteOf("https://news.alpha.example/a"), "alpha.example");
  assert.equal(siteOf("https://x.com@alpha.example/a"), "alpha.example", "user info is not the host");
  assert.equal(siteOf("https://alpha.example\\@beta.example/a"), "alpha.example", "a backslash ends the host");
  assert.equal(siteOf("https:\\\\alpha.example\\path"), "alpha.example");
  assert.equal(siteOf("https://alpha.example.:8443/a"), "alpha.example", "port and trailing dot are ignored");
  assert.equal(siteOf("https://203.0.113.7/a"), "203.0.113.7");
  assert.equal(siteOf("not a url"), null);
});

test("/research compares quotes with page text without reference markers, links or emphasis", async () => {
  // The template's own normalize, taken from the shipped skill (row 1140: Wikipedia text carries [n] markers).
  const template = await researchTemplate();
  const source = /const normalize = \(text: string\) =>[\s\S]*?\.toLowerCase\(\);/u.exec(template)?.[0];
  assert.ok(source, "the template defines normalize");
  const normalize = new Function(`${source.replace("(text: string)", "(text)")}\nreturn normalize;`)() as (text: string) => string;
  const page = normalize("In March 2024 the core was relicensed under [RSAL](https://x.example/rsal) and **SSPL** licenses.[25][a] In May 2025[citation needed] AGPL was added.");
  assert.ok(page.includes(normalize("relicensed under RSAL and SSPL licenses. In May 2025 AGPL was added")), page);
  assert.ok(!page.includes(normalize("relicensed under RSAL and AGPL")), "different words still do not match");
  assert.equal(normalize("Version [2] of"), "version of");
});

test("/research triangulates only fetched, quote-backed sources and preserves conflicts", { timeout: 60_000 }, async () => {
  clearWebFetchCacheForTests();
  const searches: string[] = [];
  const webFetchRequests: string[] = [];
  const searxng = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const query = url.searchParams.get("q") ?? "";
    searches.push(query);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ query, results: RESULTS[query] ?? [] }));
  });
  searxng.listen(0, "127.0.0.1");
  await once(searxng, "listening");
  const searxngUrl = `http://127.0.0.1:${(searxng.address() as { port: number }).port}/`;

  const script = await researchTemplate();
  const roles: string[] = [];
  const offered = new Map<string, string[]>();
  const readByQuery = new Map<string, Map<string, string>>();
  const researcherTextEnds = new Map<string, number>();
  const crossCheckRetries: string[] = [];
  let writerTask = "";
  let completionNotice = "";
  // The fixture web: WebFetch requests each hop through node:https with a connect-time public-address
  // lookup (specs/url-provenance-admission.md, "DNS changes"; covered by
  // tests/url-provenance-dns-row1495.test.ts). Here a request to a `.example` host is handed to a
  // plain HTTP server on 127.0.0.1 instead, so no DNS, TLS or outside network is used and the rest of
  // the HTTP client (headers, status, body limits) runs as shipped.
  const pages = createServer((request, response) => {
    const url = `https://${request.headers.host}${request.url ?? "/"}`;
    webFetchRequests.push(url);
    const page = PAGE_CONTENT[url];
    response.writeHead(page ? 200 : 404, { "content-type": "text/plain; charset=utf-8" });
    response.end(page ?? `no fixture page for ${url}`);
  });
  pages.listen(0, "127.0.0.1");
  await once(pages, "listening");
  const pagesPort = (pages.address() as { port: number }).port;
  const https = createRequire(import.meta.url)("node:https") as { request: (...args: unknown[]) => ClientRequest };
  const nativeHttpsRequest = https.request;
  https.request = (options: unknown, ...rest: unknown[]) => {
    const target = options as RequestOptions;
    if (typeof options !== "object" || options === null || options instanceof URL || !String(target.hostname ?? "").endsWith(".example")) {
      return nativeHttpsRequest(options, ...rest);
    }
    const callback = rest.find((item): item is (message: IncomingMessage) => void => typeof item === "function");
    const { agent: _agent, lookup: _lookup, protocol: _protocol, port: _port, hostname, ...forwarded } = target;
    return httpRequest(
      { ...forwarded, hostname: "127.0.0.1", port: pagesPort, headers: { ...(target.headers as Record<string, string>), host: String(hostname) } },
      callback,
    );
  };
  const restoreFixtureWeb = () => {
    https.request = nativeHttpsRequest;
    pages.close();
  };
  const submit = (result: unknown): ModelStep => ({ toolCall: { name: "submit_result", arguments: { result } } });
  const respond = (body: Body): ModelStep => {
    const tools = toolNames(body);
    if (!tools.includes("CreateWorkflow")) {
      const task = firstUser(body);
      const role = task.includes("Plan 3 to")
        ? "planner"
        : task.includes("Use WebSearch for:")
          ? `researcher:${QUERIES.find((query) => task.includes(query)) ?? "?"}`
          : task.includes("For each narrow factual proposition")
            ? "checker"
            : task.includes("So far only")
              ? `cross-checker:${/Claim: (.*?)\\n/u.exec(task)?.[1] ?? "?"}`
            : task.includes("Write the report for")
              ? "writer"
              : "unknown";
      if (!offered.has(role)) {
        roles.push(role);
        offered.set(role, tools.filter((name): name is string => Boolean(name)).sort());
      }
      const last = messages(body).at(-1);
      if (last?.role === "tool" && lastMessage(body).includes("submit_result") && !/error|invalid|does not match/iu.test(lastMessage(body))) {
        return { text: "Submitted." };
      }
      if (role === "planner") {
        return submit({ queries: QUERIES.map((query) => ({ query, purpose: `Find out: ${query}` })) });
      }
      if (role.startsWith("researcher:")) {
        const query = role.slice("researcher:".length);
        const reprompted = JSON.stringify(messages(body)).includes("Stop searching and fetching");
        const original = last?.role === "user" && !lastMessage(body).includes("without submitting") && !lastMessage(body).includes("Stop searching");
        if (original) return { toolCall: { name: "WebSearch", arguments: { query } } };
        if (query === NEVER_SUBMITS) {
          researcherTextEnds.set(query, (researcherTextEnds.get(query) ?? 0) + 1);
          return { text: "I found nothing relevant." };
        }
        const results = (RESULTS[query] ?? []).slice(0, 3);
        const read = readByQuery.get(query) ?? new Map<string, string>();
        readByQuery.set(query, read);
        const conversation = JSON.stringify(messages(body));
        // A source counts as read only after this actor receives that exact text from WebFetch.
        for (const result of results) {
          const page = PAGE_CONTENT[result.url];
          if (conversation.includes(result.url) && conversation.includes(page)) {
            read.set(result.url, page);
            continue;
          }
          assert.ok(conversation.includes(result.url), `search result reached ${role}: ${result.url}`);
          return {
            toolCall: {
              name: "WebFetch",
              arguments: { url: result.url, prompt: "Return the exact factual sentence from this page." },
            },
          };
        }
        if (query === LATE_SUBMITTER && !reprompted) {
          researcherTextEnds.set(query, (researcherTextEnds.get(query) ?? 0) + 1);
          return { text: "I have read the pages." };
        }
        const claims = [...read].map(([url, quote]) => {
          const result = results.find((item) => item.url === url)!;
          return { text: quote, url, title: result.title, quote };
        });
        // Provenance the script must catch from WebFetch receipts, not from the researcher's word:
        // a URL no actor fetched, and a quote that is not on the fetched page (row 1140).
        if (query === "example engine release") {
          claims.push(
            { text: "Release year 2023", url: "https://delta.example/release", title: "Delta news", quote: "Delta reports Example engine release year: 2023." },
            { text: "Release year 2023", url: "https://beta.example/release", title: "Beta news", quote: "Beta reports Example engine release year: 2023." },
          );
        }
        return submit({ claims, unreadable: [] });
      }
      if (role === "checker") {
        // The checker returns source-specific observations, including opposite release-year claims.
        // The script must derive the disagreement from exact, independently reported quotes.
        return submit({
          claims: [
            {
              text: "90 frames per second",
              evidence: [
                { url: "https://alpha.example/speed", stance: "supports", quote: PAGE_CONTENT["https://alpha.example/speed"] },
                // A part of the fetched page that no researcher reported: accepted from the receipts.
                { url: "https://www.beta.example/speed", stance: "supports", quote: "measured 90 frames per second" },
              ],
            },
            {
              text: "MIT licensed (review)",
              evidence: [
                { url: "https://alpha.example/license", stance: "supports", quote: PAGE_CONTENT["https://alpha.example/license"] },
                { url: "https://news.alpha.example/license", stance: "supports", quote: PAGE_CONTENT["https://news.alpha.example/license"] },
              ],
            },
            {
              text: "MIT licensed (docs)",
              evidence: [{ url: "https://docs.example/license", stance: "supports", quote: PAGE_CONTENT["https://docs.example/license"], primary: true }],
            },
            {
              text: "MIT licensed (mirror)",
              evidence: [
                { url: "https://alpha.example/license", stance: "supports", quote: PAGE_CONTENT["https://alpha.example/license"] },
                { url: "https://x.com@alpha.example/mirror", stance: "supports", quote: "invented mirror quote" },
              ],
            },
            {
              text: "Fastest engine",
              evidence: [
                { url: "https://alpha.example/speed", stance: "supports", quote: PAGE_CONTENT["https://alpha.example/speed"] },
                { url: "https://invented.example/claim", stance: "supports", quote: "invented URL quote" },
                { url: "https://www.beta.example/speed", stance: "supports", quote: "invented quote on a read page" },
              ],
            },
            {
              text: "Release year",
              evidence: [
                { url: "https://beta.example/release", stance: "supports", quote: PAGE_CONTENT["https://beta.example/release"] },
                { url: "https://gamma.example/release", stance: "refutes", quote: PAGE_CONTENT["https://gamma.example/release"] },
              ],
            },
          ],
        });
      }
      if (role.startsWith("cross-checker:")) {
        const claim = role.slice("cross-checker:".length);
        // The review claim has one site (alpha.example): its cross-checker searches, reads the official
        // docs and reports that page. The mirror claim's cross-checker cites a page it never fetched,
        // which the script must reject. The docs claim's cross-checker finds nothing.
        if (claim === "MIT licensed (review)") {
          if (last?.role === "user") return { toolCall: { name: "WebSearch", arguments: { query: "example engine license" } } };
          if (!JSON.stringify(messages(body)).includes(PAGE_CONTENT["https://docs.example/license"])) {
            return { toolCall: { name: "WebFetch", arguments: { url: "https://docs.example/license", prompt: "Return the exact sentence." } } };
          }
          return submit({ url: "https://docs.example/license", title: "Official docs", stance: "supports", quote: PAGE_CONTENT["https://docs.example/license"] });
        }
        if (claim === "MIT licensed (mirror)") {
          // First a page of the site that already supports the claim; the script sends it back with the
          // reason, and the second answer cites a page no actor fetched, which is rejected.
          if (!lastMessage(body).includes("already supports the claim")) {
            return submit({ url: "https://alpha.example/license", title: "Alpha", stance: "supports", quote: PAGE_CONTENT["https://alpha.example/license"] });
          }
          crossCheckRetries.push(claim);
          return submit({ url: "https://gamma.example/license", title: "Gamma", stance: "supports", quote: "Gamma says the Example engine is MIT licensed." });
        }
        return submit({ url: "", title: "", stance: "unclear", quote: "" });
      }
      if (role === "writer") {
        writerTask = task;
        return { text: "# Research report\n\nThe engine renders 90 frames per second [1]. Its release year is disputed (unverified)." };
      }
      return { text: "Fixture title" };
    }
    const last = lastMessage(body);
    if (messages(body).at(-1)?.role === "user" && last.includes("SYSTEM NOTIFICATION")) {
      completionNotice = String(messages(body).at(-1)?.content ?? "");
      return { text: "Research finished." };
    }
    if (messages(body).at(-1)?.role === "tool") return { text: "Research started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script } } };
  };

  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 200_000, promptProfile: "full" },
    auxiliaryResponder: (body) => {
      const last = (body.messages as Array<{ content?: unknown }> | undefined)?.at(-1);
      if (typeof last?.content !== "string") return undefined;
      return /^\s*Web page content:\n---\n([\s\S]*?)\n---\n/u.exec(last.content)?.[1];
    },
  }).catch((error: unknown) => {
    restoreFixtureWeb();
    searxng.close();
    throw error;
  });
  harness.host.runtimePreferences = {
    nativeSearchEnhancementsEnabled: false,
    webSearch: { backend: "searxng", useProviderSearch: false },
  };
  harness.host.heldServerRequestMethods.add("interaction/requestPermission");
  harness.host.heldServerRequestMethods.add("interaction/resolveWebSearchBackend");
  try {
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "yolo" },
      dynamicWorkflowEnabled: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: `/research ${QUESTION}` });

    const pending = () => {
      let list: Array<Record<string, unknown>> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: Array<Record<string, unknown>> } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) list = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: Array<Record<string, unknown>> } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) list = delta.patch.pendingInteractions;
        }
      }
      return list;
    };
    const resolved = new Set<string>();
    const answeredBackend = new Set<unknown>();
    const done = () =>
      harness.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Research finished." && row.state === "complete");
    const started = Date.now();
    while (!done()) {
      assert.ok(
        Date.now() - started < 30_000,
        `timed out; roles: ${roles.join(", ")}; fetched: ${webFetchRequests.join(", ")}; reads: ${JSON.stringify([...readByQuery])}`,
      );
      // The Host answers each backend request from its settings: SearXNG on 127.0.0.1.
      for (const request of harness.host.serverRequests) {
        if (request.method !== "interaction/resolveWebSearchBackend" || answeredBackend.has(request.id)) continue;
        answeredBackend.add(request.id);
        harness.host.input.write(`${JSON.stringify({ id: request.id, result: { ok: true, backend: "searxng", baseUrl: searxngUrl } })}\n`);
      }
      // The user confirms the run (and any other ask) once, as in the app.
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow =
          interaction.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId)) ??
          interaction.payload.options[0]!;
        const answer = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
        assert.equal(answer.status, "accepted", JSON.stringify(answer));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // The run completes even though one researcher never submitted a result.
    assert.match(completionNotice, /<status>completed<\/status>/u, completionNotice.slice(0, 1500));
    // Every actor ran, researchers in parallel after the planner, then the checker and the writer.
    assert.equal(roles[0], "planner", roles.join(", "));
    assert.deepEqual(roles.filter((role) => role.startsWith("researcher:")).sort(), QUERIES.map((query) => `researcher:${query}`).sort());
    assert.equal(roles.at(-5), "checker");
    assert.equal(roles.at(-1), "writer");
    assert.deepEqual(roles.slice(-4, -1).sort(), [
      "cross-checker:MIT licensed (docs)",
      "cross-checker:MIT licensed (mirror)",
      "cross-checker:MIT licensed (review)",
    ], "the three claims with one site are cross-checked (at most MAX_CROSS_CHECKS)");
    // Each researcher's searches went to the local SearXNG server, one per planned query.
    assert.deepEqual([...searches].sort(), [...QUERIES, "example engine license"].sort());
    assert.deepEqual([...new Set(webFetchRequests)].sort(), Object.keys(PAGE_CONTENT).sort(), "every counted claim came through WebFetch");
    assert.ok(answeredBackend.size >= 3, "the Host chose the backend for each search");
    // Tool lists: researchers get only the web tools (plus the result tool), the writer none.
    for (const query of QUERIES) {
      const tools = offered.get(`researcher:${query}`) ?? [];
      assert.ok(tools.includes("WebSearch") && tools.includes("WebFetch"), JSON.stringify(tools));
      assert.ok(!tools.some((name) => ["Bash", "Write", "Edit"].includes(name)), JSON.stringify(tools));
    }
    assert.ok(!(offered.get("writer") ?? []).some((name) => ["Bash", "Write", "Edit", "WebFetch", "WebSearch"].includes(name)));

    // The writer sees the enforced labels, not the checker's.
    const checkedJson = /Checked claims: (\[.*?\])\\n/u.exec(writerTask)?.[1];
    assert.ok(checkedJson, writerTask.slice(0, 800));
    const enforced = JSON.parse(JSON.parse(`"${checkedJson}"`)) as Array<{ text: string; status: string; urls: string[]; refutingUrls?: string[] }>;
    assert.deepEqual(
      enforced.map((claim) => [claim.text, claim.status, claim.urls.length]),
      [
        ["90 frames per second", "supported", 2],
        ["MIT licensed (review)", "supported", 3],
        ["MIT licensed (docs)", "supported", 1],
        ["MIT licensed (mirror)", "single-source", 1],
        ["Fastest engine", "single-source", 1],
        ["Release year", "contradicted", 2],
      ],
    );
    assert.ok(!enforced.some((claim) => claim.urls.includes("https://invented.example/claim")), "an unread URL is dropped");
    assert.deepEqual(enforced.find((claim) => claim.text === "Release year")?.refutingUrls, ["https://gamma.example/release"]);
    assert.ok(!enforced.find((claim) => claim.text === "Fastest engine")?.urls.includes("https://www.beta.example/speed"), "a quote not reported by its researcher is dropped");

    // The run counts the seven URLs the researchers actually fetched, not every search result.
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const unescaped = resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    assert.deepEqual(JSON.parse(unescaped), { sources: 7, supported: 3, unverified: 3, unreadable: 0, dropped: 2, failedQueries: 1, checkFailed: false, crossChecked: 1 }, completionNotice);
    // The late submitter ended two turns without a result (its ask and the runtime's nudge), was asked
    // again by the script and then submitted; the history researcher never did and cost one query.
    assert.equal(researcherTextEnds.get(LATE_SUBMITTER), 2);
    assert.equal(researcherTextEnds.get(NEVER_SUBMITS), 4, "ask + nudge, then the script's re-prompt + nudge");
    assert.ok(writerTask.includes(NEVER_SUBMITS), "the writer is told which query returned no findings");
    // The writer never sees the claims the receipts refuted.
    assert.ok(!writerTask.includes("delta.example"), "an unfetched URL never reaches the writer");
    assert.ok(!writerTask.includes("gamma.example/license"), "a cross-check citing an unfetched page is rejected");
    assert.deepEqual(crossCheckRetries, ["MIT licensed (mirror)"], "a same-site answer is sent back once with the reason");
    assert.deepEqual(enforced.find((claim) => claim.text === "MIT licensed (review)")?.urls.map((url) => new URL(url).hostname).sort(), [
      "alpha.example",
      "docs.example",
      "news.alpha.example",
    ], "the cross-check added a second site");
    assert.ok(!writerTask.includes("release year: 2023"), "a quote that is not on the fetched page never reaches the writer");
    assert.match(completionNotice, /<status>completed<\/status>/u);
  } finally {
    await harness.close();
    clearWebFetchCacheForTests();
    restoreFixtureWeb();
    searxng.close();
  }
});
