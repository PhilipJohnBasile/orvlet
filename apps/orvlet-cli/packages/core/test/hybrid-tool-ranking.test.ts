// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hybrid-tool-ranking.test.ts
// Meaning-based ranking of deferred tools (specs/hybrid-tool-search.md): BM25, fusion, the cache,
// ToolSearch's fallback to word matching, per-turn selection, and the committed benchmark.
import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemorySessionEventStore,
  type KnowledgeEmbedResult,
  type KnowledgeSearchPort,
  type Model,
  type ModelToolContract,
  type SessionId,
} from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { selectTurnCapabilities } from "../src/runtime/methods/capability-selection.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";
import { searchDeferredTools } from "../src/tool/deferred-tools.ts";
import { createToolSearchToolEntry } from "../src/tool/handlers/tool-search.ts";
import { bm25Rank, rankToolsHybrid, ToolVectorCache, type ToolEmbed } from "../src/tool/hybrid-tool-ranking.ts";
import type { ToolEntry } from "../src/tool/types.ts";
import { evaluateRankers, loadFixtures } from "./support/tool-ranking-benchmark.ts";

function tool(name: string, description: string): ModelToolContract {
  return { name, description, inputSchema: { type: "object", properties: {} } } as unknown as ModelToolContract;
}

/** A tiny concept encoder: each concept is a group of words that mean the same thing. */
const CONCEPTS = [
  ["calendar", "event", "meeting", "appointment", "schedule", "dentist"],
  ["email", "mail", "message", "inbox", "letter"],
  ["weather", "forecast", "umbrella", "rain", "temperature"],
  ["database", "sql", "table", "query"],
  ["music", "song", "track", "playlist", "jazz"],
];
function conceptVector(text: string): number[] {
  const words = text.toLowerCase().match(/[a-z]+/gu) ?? [];
  return CONCEPTS.map((group) => words.filter((word) => group.includes(word)).length);
}
function fakeEmbed(calls: Array<{ purpose: string; count: number }> = [], identity = "concepts-1"): ToolEmbed {
  return async (texts, purpose): Promise<KnowledgeEmbedResult> => {
    calls.push({ purpose, count: texts.length });
    return { ok: true, identity, vectors: texts.map(conceptVector) };
  };
}

const CATALOG = [
  tool("mcp__cal__create_event", "Creates a calendar event with time and attendees."),
  tool("mcp__mail__send_message", "Sends an email to recipients."),
  tool("mcp__wx__get_forecast", "Returns the weather forecast for a city."),
  tool("mcp__db__run_query", "Runs a SQL query on the database."),
  tool("mcp__music__play_track", "Plays a song on the active device."),
];

test("BM25 ranks a name match above a description-only match and ignores stop words", () => {
  const tools = [tool("mcp__a__helper", "Opens the calendar for you."), tool("mcp__b__calendar", "Something else.")];
  assert.deepEqual(bm25Rank(tools, "please the calendar").map((hit) => hit.index), [1, 0]);
  assert.deepEqual(bm25Rank(tools, "the of and"), []);
  assert.deepEqual(bm25Rank(tools, "zebra"), []);
});

test("hybrid ranking finds a tool by meaning where no word is shared", async () => {
  const query = "umbrella tomorrow";
  assert.equal(searchDeferredTools(CATALOG, query).tools.length, 0, "word matching finds nothing");
  const ranking = await rankToolsHybrid({ tools: CATALOG, query, embed: fakeEmbed(), cache: new ToolVectorCache() });
  assert.equal(ranking?.ranked[0]?.tool.name, "mcp__wx__get_forecast");
  assert.equal(ranking?.ranked.length, 1, "unrelated tools stay out");
});

test("document vectors are encoded once per tool and an identity change drops them", async () => {
  const calls: Array<{ purpose: string; count: number }> = [];
  const cache = new ToolVectorCache();
  await rankToolsHybrid({ tools: CATALOG, query: "play a song", embed: fakeEmbed(calls), cache });
  assert.deepEqual(calls.filter((call) => call.purpose === "document").map((call) => call.count), [5]);
  await rankToolsHybrid({ tools: CATALOG, query: "send a letter", embed: fakeEmbed(calls), cache });
  assert.equal(calls.filter((call) => call.purpose === "document").length, 1, "no re-encoding");
  assert.equal(cache.size, 5);
  await rankToolsHybrid({ tools: CATALOG, query: "send a letter", embed: fakeEmbed(calls, "concepts-2"), cache });
  assert.equal(calls.filter((call) => call.purpose === "document").length, 2, "re-encoded for the new encoder");
});

test("an unavailable or failing encoder returns null so word matching stays in charge", async () => {
  const failing: ToolEmbed = async () => ({ ok: false, reason: "notConfigured", errorMessage: "No encoder." });
  assert.equal(await rankToolsHybrid({ tools: CATALOG, query: "weather", embed: failing, cache: new ToolVectorCache() }), null);
  const partial: ToolEmbed = async (_texts, purpose) =>
    purpose === "query"
      ? { ok: true, identity: "x", vectors: [conceptVector("weather")] }
      : { ok: false, reason: "failed", errorMessage: "Encoder died." };
  const ranking = await rankToolsHybrid({ tools: CATALOG, query: "weather forecast", embed: partial, cache: new ToolVectorCache() });
  assert.equal(ranking?.ranked[0]?.tool.name, "mcp__wx__get_forecast", "BM25 alone still ranks");
});

function toolSearchHandler(port: KnowledgeSearchPort | undefined) {
  const cache = new ToolVectorCache();
  const entry = createToolSearchToolEntry(() => CATALOG, () => cache);
  return async (query: string, maxResults?: number) => {
    const output = (await entry.handler(
      { query, ...(maxResults ? { max_results: maxResults } : {}) },
      { sessionId: "s", ...(port ? { knowledgeSearchPort: port } : {}) } as never,
    )) as { tools: Array<{ name: string }>; unknown?: string[] };
    return output;
  };
}

function port(embed: ToolEmbed | undefined): KnowledgeSearchPort {
  return {
    ...(embed ? { embed: async (input: { texts: readonly string[]; purpose?: "query" | "document" }) => embed(input.texts, input.purpose ?? "document") } : {}),
    search: async () => ({ ok: false }) as never,
  } as unknown as KnowledgeSearchPort;
}

test("ToolSearch ranks by meaning with an encoder and keeps word matching without one", async () => {
  const withEncoder = toolSearchHandler(port(fakeEmbed()));
  assert.deepEqual((await withEncoder("umbrella tomorrow")).tools.map((t) => t.name), ["mcp__wx__get_forecast"]);

  for (const missing of [toolSearchHandler(undefined), toolSearchHandler(port(undefined)), toolSearchHandler(port(async () => ({ ok: false, reason: "notLocal", errorMessage: "Remote." })))]) {
    assert.deepEqual((await missing("umbrella tomorrow")).tools, [], "same as before: no word shared");
    assert.deepEqual((await missing("weather forecast")).tools.map((t) => t.name), searchDeferredTools(CATALOG, "weather forecast").tools.map((t) => t.name));
  }
  const exact = await withEncoder("select:mcp__db__run_query,mcp__nope");
  assert.deepEqual(exact.tools.map((t) => t.name), ["mcp__db__run_query"]);
  assert.deepEqual(exact.unknown, ["mcp__nope"]);
});

test("a throwing encoder falls back to word matching", async () => {
  const run = toolSearchHandler(port(async () => { throw new Error("socket closed"); }));
  assert.deepEqual((await run("music track")).tools.map((t) => t.name), ["mcp__music__play_track"]);
});

function mcpEntry(name: string, description: string): ToolEntry {
  return {
    capability: name,
    metadata: { name, description, readOnly: true, destructive: false, concurrentSafe: true, sideEffectScope: "none", riskLevel: "low", needsApproval: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    handler: async () => ({ ok: true }),
  } as unknown as ToolEntry;
}

test("per-turn selection adds the clearly similar tool by meaning and never without an encoder", async (t) => {
  const runtime = new AgentRuntime("hybrid-selection" as SessionId, { mcp: { enabled: false }, promptProfile: "full" } as never, {
    eventStore: new InMemorySessionEventStore(),
    modelFactory: () => {
      throw new Error("No model request is needed");
    },
  });
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  for (let index = 0; index < 40; index += 1) internal.registry.register(mcpEntry(`mcp__filler__tool_${index}`, `Filler number ${index}.`));
  internal.registry.register(mcpEntry("mcp__wx__get_forecast", "Returns the weather forecast for a city."));
  internal.registry.register(mcpEntry("mcp__music__play_track", "Plays a song on the active device."));
  internal.cachedTools = null;
  const model = {
    providerId: "fixture",
    modelId: "fixture-model",
    properties: { contextWindow: 32_768, inputFormat: { supportsImage: false } },
    optionSpecs: { maxOutputTokens: { max: 4096 } },
  } as unknown as Model;
  assert.ok(internal.getTools(model).some((entry) => entry.name === "ToolSearch"));
  const state = { input: "umbrella tomorrow", model } as unknown as RegularTurnLoopState;

  assert.equal(await selectTurnCapabilities(internal, state), "", "no encoder: no word matches, nothing selected");

  internal.knowledgeSearchPort = port(fakeEmbed());
  const reminder = await selectTurnCapabilities(internal, state);
  assert.match(reminder, /- mcp__wx__get_forecast: Returns the weather forecast for a city\./u);
  assert.doesNotMatch(reminder, /music/u);
  assert.ok(internal.getTools(model).some((entry) => entry.name === "mcp__wx__get_forecast"), "loaded for the session");
});

test("committed benchmark: 150+ labelled requests over 500+ tools, hybrid not worse on any metric", async () => {
  const fixtures = await loadFixtures();
  assert.ok(fixtures.requests.length >= 150, `requests: ${fixtures.requests.length}`);
  assert.ok(fixtures.tools.length >= 500, `tools: ${fixtures.tools.length}`);
  const names = new Set(fixtures.tools.map((entry) => entry.name));
  assert.equal(names.size, fixtures.tools.length, "unique tool names");
  for (const request of fixtures.requests) {
    assert.ok(request.relevant.length > 0 && request.relevant.every((name) => names.has(name)), `${request.id} labels resolve`);
  }
  const { words, hybrid } = await evaluateRankers(fixtures);
  console.log(JSON.stringify({ encoder: fixtures.encoder, tools: fixtures.tools.length, requests: fixtures.requests.length, words, hybrid }));
  assert.ok(hybrid.top1 >= words.top1, "top-1");
  assert.ok(hybrid.top5 >= words.top5, "top-5");
  assert.ok(hybrid.needlessLoadsPerRequest <= words.needlessLoadsPerRequest, "needless loads");
  assert.ok(hybrid.missed <= words.missed, "missed requests");
  const half = Math.floor(fixtures.requests.length / 2);
  for (const part of [fixtures.requests.slice(0, half), fixtures.requests.slice(half)]) {
    const split = await evaluateRankers(fixtures, part);
    assert.ok(split.hybrid.top1 >= split.words.top1 && split.hybrid.top5 >= split.words.top5, "also on each half");
  }
});
