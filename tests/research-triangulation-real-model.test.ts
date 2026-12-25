// Run with: ORVLET_REAL_MODEL_GGUF=<path.gguf> pnpm exec tsx --test tests/research-triangulation-real-model.test.ts
// Row 1140 real-model acceptance (specs/source-triangulation.md, "Real-model run"): the shipped
// `deep-research` template runs through the real dynamic workflow and real WebSearch/WebFetch handlers,
// but the planner, researchers, checker, writer and WebFetch page-reading calls are answered by a REAL
// local model served by llama-server (no scripted answers). The web is a fixture: a SearXNG-compatible
// loopback server and fetch interception for the fixture pages, which hold dated statements of the Redis license history: agreeing sources, a primary source, and one stale source that conflicts.
// The assertions are the invariants the template's code must hold whatever the model says (including
// row 1140's provenance rule: every accepted quote is on a page that was really fetched); the model's
// semantic judgments are recorded, not asserted. Skipped unless ORVLET_REAL_MODEL_GGUF is set.
// Live web mode (ORVLET_SEARXNG_URL=<a SearXNG instance with JSON output>): search goes to that
// instance and WebFetch reads the real public pages; quotes are then checked against the WebFetch
// receipts' extracted page text. The run also records whether it met row 1140's criterion: a claim
// supported by two sites, and a conflicting source surfaced as a refutation.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { clearWebFetchCacheForTests } from "../apps/orvlet-cli/packages/core/src/tool/handlers/webfetch.ts";
// The runtime uses the built core, so the receipts are read from the same (dist) module instance.
import { allWebFetchReceiptsForTests, clearWebFetchReceiptsForTests } from "../apps/orvlet-cli/packages/core/dist/tool/handlers/webfetch-receipts.js";
import { NodeHttpClientAdapter } from "../apps/orvlet-cli/packages/bootstrap/node_modules/@orvlet/adapters/dist/http/index.js";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;

// WebFetch now resolves hosts itself (public-address pinned lookup), so fixture `.example` pages are
// served by replacing the Node HTTP client's request for those hosts only; every other URL, and the
// WebFetch handler, redirect, domain-policy and content-extraction code, run unmodified.
function serveFixturePages(serve: (url: URL) => string | undefined, serveAll = false): () => void {
  const original = NodeHttpClientAdapter.prototype.request;
  NodeHttpClientAdapter.prototype.request = async function (this: unknown, request, options) {
    const url = new URL(request.url);
    if (url.hostname === "127.0.0.1" || (!serveAll && !url.hostname.endsWith(".example"))) return original.call(this, request, options);
    const page = serve(url);
    const body = new TextEncoder().encode(page ?? "not found");
    return {
      url: url.toString(),
      status: page === undefined ? 404 : 200,
      statusText: page === undefined ? "Not Found" : "OK",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body,
      bytes: body.byteLength,
      durationMs: 1,
      egress: { customCa: false, proxied: false },
    };
  } as typeof original;
  return () => {
    NodeHttpClientAdapter.prototype.request = original;
  };
}
const GGUF = process.env.ORVLET_REAL_MODEL_GGUF;
const RECEIPT_DIR = process.env.ORVLET_RECEIPT_DIR;
const QUESTION = process.env.ORVLET_RESEARCH_QUESTION ?? "Under which license or licenses is Redis 8 available, and what changed from older Redis versions?";
const RUN_NAME = process.env.ORVLET_RUN_NAME ?? "real-model-run";
const LIVE_SEARXNG_URL = process.env.ORVLET_SEARXNG_URL;
// llama-server slots and per-slot context; the runtime is told the per-slot window so it compacts
// before the server would reject an over-long request.
// The main session's prompt with the /research skill needs a window of about 64K tokens, or the runtime
// compacts before CreateWorkflow is offered.
const SLOTS = Number(process.env.ORVLET_LLAMA_SLOTS ?? "5");
const SLOT_CONTEXT = Number(process.env.ORVLET_LLAMA_SLOT_CONTEXT ?? "65536");

const RESULTS = [
  { url: "https://redis.io/legal/licenses/", title: "Redis licenses", content: "Licenses that apply to Redis releases." },
  { url: "https://en.wikipedia.org/wiki/Redis", title: "Redis - Wikipedia", content: "Redis is an in-memory data store." },
  { url: "https://github.com/redis/redis", title: "redis/redis on GitHub", content: "Source repository of Redis." },
  { url: "https://blog.example.org/2022/redis-bsd", title: "Why Redis is BSD licensed (2022)", content: "Archived post about the Redis license." },
];
// Short statements of public, dated facts about the Redis license history, written for this fixture.
// Hosts are named in the fixture only so a model's own domain filters match; no live network is used.
const PAGES: Record<string, string> = {
  "https://redis.io/legal/licenses/":
    "Redis licenses. Redis 7.2 and earlier were released under the three-clause BSD license. Starting with Redis 7.4 (March 2024) Redis was dual licensed under the Redis Source Available License v2 (RSALv2) and the Server Side Public License v1 (SSPLv1). Starting with Redis 8 (May 2025) Redis is available under RSALv2, SSPLv1 or the GNU Affero General Public License v3 (AGPLv3), at the user's choice.",
  "https://en.wikipedia.org/wiki/Redis":
    "Redis. Licensing: Redis was originally released under the BSD license. In March 2024 the project changed to dual RSALv2 and SSPLv1 licensing. In May 2025 the AGPLv3 was added as an additional option with Redis 8.",
  "https://github.com/redis/redis":
    "redis/redis README. License: Redis 8 is tri-licensed under RSALv2, SSPLv1 and AGPLv3. Versions 7.2.x and below remain under the BSD 3-clause license.",
  "https://blog.example.org/2022/redis-bsd":
    "Posted in 2022. Redis is open source software released under the three-clause BSD license, and that is the only license that applies to every Redis version.",
};

async function template(): Promise<string> {
  const skill = await readFile(
    join(import.meta.dirname, "../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/deep-research/SKILL.md"),
    "utf8",
  );
  const block = /<!-- compile -->\n```ts\n([\s\S]*?)\n```/u.exec(skill)?.[1];
  assert.ok(block);
  const adapted = block.replace(
    `const QUESTION = "Put the user's question here, in their words.";`,
    `const QUESTION = ${JSON.stringify(QUESTION)};`,
  );
  assert.notEqual(adapted, block);
  return adapted;
}

async function waitForLlama(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`llama-server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("llama-server did not become healthy");
}

test("/research with a real local model keeps the code-enforced triangulation invariants", { skip: !GGUF, timeout: 1_500_000 }, async () => {
  clearWebFetchCacheForTests();
  const llamaPort = 18000 + Math.floor(Math.random() * 1000);
  clearWebFetchReceiptsForTests();
  const llama = spawn(
    "llama-server",
    ["-m", GGUF!, "--host", "127.0.0.1", "--port", String(llamaPort), "-c", String(SLOTS * SLOT_CONTEXT), "-np", String(SLOTS), "--no-kv-unified", "-ngl", "99", "--jinja"],
    { stdio: "ignore" },
  );
  const modelCalls: Array<{ role: string; tools: boolean; ms: number; reply: unknown; error?: string }> = [];
  const searches: string[] = [];
  const fetched: string[] = [];
  const checkerResults: unknown[] = [];
  const researcherResults: Record<string, unknown> = {};
  let writerTask = "";
  let writerReport = "";
  let completionNotice = "";
  const searxng = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    searches.push(url.searchParams.get("q") ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ query: url.searchParams.get("q"), results: RESULTS }));
  });
  const nativeFetch = globalThis.fetch;
  let restoreFetch = () => {};
  let harness: Awaited<ReturnType<typeof startProtocolAgent>> | undefined;
  try {
    await waitForLlama(llamaPort, llama);
    let searxngUrl = LIVE_SEARXNG_URL ?? "";
    if (LIVE_SEARXNG_URL) {
      // Real pages: record each requested URL and pass the request through unchanged.
      const original = NodeHttpClientAdapter.prototype.request;
      NodeHttpClientAdapter.prototype.request = async function (this: unknown, request, options) {
        const url = new URL(request.url);
        if (url.hostname !== "127.0.0.1") fetched.push(url.toString());
        return original.call(this, request, options);
      } as typeof original;
      restoreFetch = () => {
        NodeHttpClientAdapter.prototype.request = original;
      };
    } else {
      searxng.listen(0, "127.0.0.1");
      await once(searxng, "listening");
      searxngUrl = `http://127.0.0.1:${(searxng.address() as { port: number }).port}/`;
      restoreFetch = serveFixturePages((url) => {
        fetched.push(url.toString());
        return PAGES[url.toString()];
      }, true);
    }
    const roleOf = (task: string) =>
      task.includes("Plan 3 to")
        ? "planner"
        : task.includes("Use WebSearch for:")
          ? "researcher"
          : task.includes("For each narrow factual proposition")
            ? "checker"
            : task.includes("So far only")
              ? "cross-checker"
              : task.includes("Write the report for")
              ? "writer"
              : "other";
    const forward = async (body: Body, label: string): Promise<ModelStep> => {
      const started = Date.now();
      const { stream: _stream, stream_options: _options, ...rest } = body;
      const response = await nativeFetch(`http://127.0.0.1:${llamaPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...rest, stream: false, temperature: Number(process.env.ORVLET_TEMPERATURE ?? "0") }),
        signal: AbortSignal.timeout(300_000),
      });
      const raw = await response.text();
      let json: { choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ function: { name: string; arguments: string } }> } }> } = {};
      try {
        json = JSON.parse(raw) as typeof json;
      } catch {
        // recorded below as an error
      }
      const error = response.ok ? undefined : `HTTP ${response.status}: ${raw.slice(0, 300)}`;
      const message = json.choices?.[0]?.message ?? {};
      const call = message.tool_calls?.[0];
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      let step: ModelStep;
      if (call) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          // keep empty arguments; the tool reports the error to the model
        }
        step = { toolCall: { name: call.function.name, arguments: args } };
        if (label === "checker" && call.function.name === "submit_result") checkerResults.push(args);
        if (label === "researcher" && call.function.name === "submit_result") researcherResults[`r${Object.keys(researcherResults).length}`] = args;
      } else {
        step = { text: message.content ?? "" };
        if (label === "writer") writerReport = message.content ?? "";
      }
      if (LIVE_SEARXNG_URL && label === "researcher" && call?.function.name === "WebSearch") searches.push(String((step as { toolCall: { arguments: { query?: unknown } } }).toolCall.arguments.query ?? ""));
      modelCalls.push({ role: label, tools: hasTools, ms: Date.now() - started, reply: "text" in step ? step.text.slice(0, 400) : step.toolCall, ...(error ? { error } : {}) });
      return step;
    };
    const script = await template();
    harness = await startProtocolAgent(
      async (body) => {
        const tools = ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
        if (tools.includes("CreateWorkflow")) {
          const messages = (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
          const last = messages.at(-1);
          if (last?.role === "user" && JSON.stringify(last).includes("SYSTEM NOTIFICATION")) {
            completionNotice = String(last.content ?? "");
            return { text: "Research finished." };
          }
          if (last?.role === "tool") return { text: "Research started." };
          return { toolCall: { name: "CreateWorkflow", arguments: { script } } };
        }
        const task = JSON.stringify(((body.messages as Array<{ role: string }>) ?? []).filter((m) => m.role === "user").slice(0, 2));
        const role = roleOf(task);
        if (role === "writer") writerTask = task;
        return forward(body, role);
      },
      {
        modelProperties: { contextWindow: SLOT_CONTEXT, promptProfile: "full" },
        sideResponder: (body) => forward(body, "side"),
      },
    );
    harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, webSearch: { backend: "searxng", useProviderSearch: false } };
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    harness.host.heldServerRequestMethods.add("interaction/resolveWebSearchBackend");
    const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" }, dynamicWorkflowEnabled: true });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: `/research ${QUESTION}` });
    const pending = () => {
      let list: Array<Record<string, unknown>> = [];
      for (const wire of harness!.host.frames) {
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
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Research finished." && row.state === "complete");
    const started = Date.now();
    let timedOut = false;
    while (!done()) {
      // Stop before the lane's 21-minute limit so the run record is still written.
      if (Date.now() - started > Number(process.env.ORVLET_RUN_DEADLINE_MS ?? "1080000")) {
        timedOut = true;
        break;
      }
      for (const request of harness.host.serverRequests) {
        if (request.method !== "interaction/resolveWebSearchBackend" || answeredBackend.has(request.id)) continue;
        answeredBackend.add(request.id);
        harness.host.input.write(`${JSON.stringify({ id: request.id, result: { ok: true, backend: "searxng", baseUrl: searxngUrl } })}\n`);
      }
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow = interaction.payload.options.find((o) => /allow/iu.test(`${o.kind ?? ""} ${o.optionId}`) && !/always|full/iu.test(o.optionId)) ?? interaction.payload.options[0]!;
        await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Invariants the template's code must hold regardless of what the model said.
    const status = /<status>(\w+)<\/status>/u.exec(completionNotice)?.[1];
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const result = status === "completed"
      ? (JSON.parse(resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")) as { sources: number; supported: number; unverified: number; unreadable: number; dropped?: number })
      : undefined;
    const checkedJson = /Checked claims: (\[.*?\])\\n/u.exec(writerTask)?.[1];
    const enforced = checkedJson
      ? (JSON.parse(JSON.parse(`"${checkedJson}"`)) as Array<{ text: string; status: string; urls: string[]; refutingUrls?: string[]; evidence?: Array<{ url: string; stance: string; quote: string }> }>)
      : [];
    // The same comparison the template makes (specs/source-triangulation.md, "Enforce").
    const normalize = (text: string) =>
      text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/\[(?:\d+|[a-z]|citation needed)\]/giu, "").replace(/[*_`#>|~]/gu, " ").replace(/[\u2018\u2019]/gu, "'").replace(/[\u201C\u201D]/gu, '"').replace(/\s+/gu, " ").trim().toLowerCase();
    const normalizeQuote = (quote: string) =>
      normalize(quote.trim().replace(/^["'\u201C\u2018]+|["'\u201D\u2019]+$/gu, "").replace(/(\.\.\.|\u2026)$/u, ""));
    const siteOf = (url: string) => new URL(url).hostname.split(".").slice(-2).join(".");
    const receipts = allWebFetchReceiptsForTests();
    const receiptText = new Map<string, string>();
    for (const receipt of receipts) {
      if (!receipt.ok) continue;
      for (const url of new Set([receipt.url, receipt.finalUrl])) receiptText.set(url, `${receiptText.get(url) ?? ""}\n${receipt.text}`);
    }
    const known = LIVE_SEARXNG_URL ? new Set(receiptText.keys()) : new Set(Object.keys(PAGES));
    const fetchedSet = LIVE_SEARXNG_URL ? new Set(receiptText.keys()) : new Set(fetched);
    const violations: string[] = [];
    for (const claim of enforced) {
      for (const url of [...claim.urls, ...(claim.refutingUrls ?? [])]) {
        if (!known.has(url)) violations.push(`unknown URL ${url} in "${claim.text}"`);
        if (!fetchedSet.has(url)) violations.push(`unfetched URL ${url} in "${claim.text}"`);
      }
      for (const source of claim.evidence ?? []) {
        const page = LIVE_SEARXNG_URL ? receiptText.get(source.url) : PAGES[source.url];
        if (source.stance !== "unclear" && (page === undefined || !normalize(page).includes(normalizeQuote(source.quote)))) {
          violations.push(`quote not on fetched page ${source.url}: "${source.quote}" in "${claim.text}"`);
        }
      }
      if (claim.status === "contradicted" && !(claim.refutingUrls ?? []).length) violations.push(`contradicted without refuting source: ${claim.text}`);
      if (claim.status === "supported" && new Set(claim.urls.map(siteOf)).size < 2 && !claim.urls.length) violations.push(`supported without source: ${claim.text}`);
    }
    if (result) {
      assert.ok(result.sources <= fetchedSet.size, "counted sources never exceed pages actually fetched");
      assert.equal(result.supported + result.unverified, enforced.length, "result counts match the enforced labels");
    }
    // Row 1140's criterion, recorded per run (semantic quality stays a model judgment).
    const supportedSites = enforced
      .filter((claim) => claim.status === "supported")
      .map((claim) => ({ text: claim.text, sites: [...new Set(((claim as { supportingUrls?: string[] }).supportingUrls ?? []).map(siteOf))] }));
    const criterion = {
      completed: status === "completed",
      twoSiteSupported: supportedSites.filter((claim) => claim.sites.length >= 2),
      conflictsSurfaced: enforced
        .filter((claim) => claim.status === "contradicted" && (claim.refutingUrls ?? []).length > 0)
        .map((claim) => ({ text: claim.text, supportingUrls: (claim as { supportingUrls?: string[] }).supportingUrls ?? [], refutingUrls: claim.refutingUrls })),
      reportMentionsConflict: /contradict|conflict|disagree|both sides|however/iu.test(writerReport),
    };
    const met = criterion.completed && criterion.twoSiteSupported.length > 0 && criterion.conflictsSurfaced.length > 0 && violations.length === 0;
    if (RECEIPT_DIR) {
      mkdirSync(RECEIPT_DIR, { recursive: true });
      writeFileSync(
        join(RECEIPT_DIR, `${RUN_NAME}.json`),
        JSON.stringify(
          {
            question: QUESTION,
            gguf: GGUF,
            templateSha256: createHash("sha256").update(script).digest("hex"),
            web: LIVE_SEARXNG_URL ? { search: "local SearXNG container", pages: "live public web" } : { search: "fixture", pages: "fixture" },
            llama: { slots: SLOTS, slotContext: SLOT_CONTEXT },
            status: status ?? (timedOut ? "timed-out" : undefined),
            completionNotice: status === "completed" ? undefined : completionNotice.slice(0, 3000),
            result,
            criterion,
            criterionMet: met,
            searches,
            fetched,
            receipts: receipts.map((receipt) => ({ url: receipt.url, finalUrl: receipt.finalUrl, status: receipt.status, ok: receipt.ok, chars: receipt.text.length })),
            enforced,
            violations,
            checkerResults,
            researcherResults,
            writerReport,
            modelCalls,
          },
          null,
          2,
        ),
      );
    }
    assert.ok(!timedOut, `timed out; calls: ${JSON.stringify(modelCalls.map((c) => [c.role, c.ms]))}`);
    assert.deepEqual(violations, []);
    assert.equal(status, "completed", completionNotice.slice(0, 1500));
    assert.ok(fetched.length >= 1, "researchers fetched at least one page");
    assert.ok(checkerResults.length >= 1, "the real checker returned a result");
  } finally {
    await harness?.close().catch(() => undefined);
    clearWebFetchCacheForTests();
    clearWebFetchReceiptsForTests();
    restoreFetch();
    searxng.close();
    llama.kill("SIGTERM");
  }
});
