#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Deterministic generator for the row 2243 agent-replay fixture
// (specs/orvlet-engine-runtime-parity.md, "Agent replay benchmark for prompt-cache behaviour").
// Writes bench/fixtures/agent-replay-coding-trace.json: a recorded coding trace of two
// interleaved conversations carrying 30 tool calls plus a second question, shaped like the agent
// requests in specs/orvlet-engine-cache-and-reasoning.md (system + tools, user, assistant
// tool_calls, tool results, one `prompt_cache_key` per conversation session). No randomness, no
// network, no real user data: running it twice writes identical bytes.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const output = join(here, "fixtures", "agent-replay-coding-trace.json");

const tools = [
  {
    name: "read_file",
    description: "Read one file from the workspace and return its text.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative file path." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_directory",
    description: "List the entries of one workspace directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative directory path." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "search_code",
    description: "Search tracked sources for a literal string and return the matching lines.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Literal text to find." },
        glob: { type: "string", description: "Optional file glob, for example **/*.ts." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "run_tests",
    description: "Run one test file and report the pass and fail counts.",
    parameters: {
      type: "object",
      properties: { file: { type: "string", description: "Test file to run." } },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "apply_patch",
    description: "Apply one hunk of a file edit and return the new line count.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path." },
        hunk: { type: "string", description: "Unified diff hunk without the file header." },
      },
      required: ["path", "hunk"],
      additionalProperties: false,
    },
  },
];

const system = [
  "You are a coding agent working inside one local workspace. Read files before you edit them.",
  "Answer from the workspace contents only; never invent a file that was not listed to you.",
  "Keep replies short: one paragraph unless the task asks for a list.",
  "Tools available for this session:",
  ...tools.map((tool) => `- ${tool.name}: ${tool.description}`),
  "When a tool returns an error, adjust the arguments once, then report the failure plainly.",
].join("\n");

// session keys follow the shape Orvlet's own agent requests use: `orvlet-` plus 32 hex characters
// of SHA-256 over the session id (specs/orvlet-engine-cache-and-reasoning.md).
const sessionKey = (session) => "orvlet-" + createHash("sha256").update(`row2243 ${session}`).digest("hex").slice(0, 32);

let callCounter = 0;
// One recorded round: an assistant tool call plus the tool result carrying the next context note.
function round(name, args, resultNote) {
  callCounter += 1;
  const id = `call_${String(callCounter).padStart(3, "0")}`;
  return [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
    { role: "tool", tool_call_id: id, content: resultNote },
  ];
}

const mainRounds = [
  ["list_directory", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine" }, "EngineBenchmark.swift EngineModelHost.swift LocalModelServer.swift NativePromptReuse.swift (2 more entries)"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineBenchmark.swift" }, "enum EngineBenchmark { struct Settings { var promptTokens = 512; var runs = 3 ... } } (904 lines)"],
  ["search_code", { query: "timeToFirstTokenMs" }, "EngineBenchmark.swift:93 EngineBenchmark.swift:359 EngineBenchmark.swift:562"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineBenchmark.swift" }, "Run.timeToFirstTokenMs is end to end: request accepted to the first visible text."],
  ["search_code", { query: "cachedPromptTokens" }, "LocalModelServer.swift:173 LocalModelServer.swift:360 NativeAPIGeneration.swift:46"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/LocalModelServer.swift" }, "public let cachedPromptTokens: Int // served from the previous request cache."],
  ["run_tests", { file: "Tests/OrvletEngineTests/EngineStageClocksTests.swift" }, "Test Suite 'EngineStageClocksTests': 11 passed, 0 failed, in 0.42 s"],
  ["search_code", { query: "NativePromptReuse.rewind" }, "NativePromptReuse.swift:503 NativePromptReuse.swift:515 SharedPromptPrefixTree.swift:350"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativePromptReuse.swift" }, "rewind admits a partial hit only when both schedules share whole leading chunks."],
  ["list_directory", { path: "packages/desktop/native/orvlet-engine/Tests/OrvletEngineTests" }, "EngineBenchmarkQualityTests.swift EngineStageClocksTests.swift NativePromptReuseTests.swift (41 more entries)"],
  ["run_tests", { file: "Tests/OrvletEngineTests/NativePromptReuseTests.swift" }, "Test Suite 'NativePromptReuseTests': 14 passed, 0 failed, in 0.31 s"],
  ["apply_patch", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineBenchmark.swift", hunk: "@@ -93,1 +93,2 @@\n+  /// End to end: request accepted to the first visible text." }, "EngineBenchmark.swift now 905 lines."],
  ["run_tests", { file: "Tests/OrvletEngineTests/EngineBenchmarkQualityTests.swift" }, "Test Suite 'EngineBenchmarkQualityTests': 9 passed, 0 failed, in 0.27 s"],
  ["search_code", { query: "medianFollowUpCachedTokens" }, "EngineBenchmark.swift:156 EngineBenchmark.swift:674"],
  ["read_file", { path: "specs/orvlet-engine-runtime-parity.md" }, "Benchmark receipts are files the engine writes in {stateDirectory}/benchmarks/."],
];

const reviewRounds = [
  ["list_directory", { path: "docs/parity-workstreams/receipts" }, "eng-cache-20261029 eng-api-20261029 k5b-20261029 (580 more entries)"],
  ["read_file", { path: "docs/parity-workstreams/receipts/k5b-20261029/2172/README.md" }, "# Row 2172: context-window benchmark with cold and cached first-token pairs (HAVE)"],
  ["search_code", { query: "prompt_cache_key" }, "orvlet-engine-cache-and-reasoning.md:9 EngineBenchmark.swift:329 LocalAPIRequest.swift:74"],
  ["read_file", { path: "specs/orvlet-engine-cache-and-reasoning.md" }, "A request only ever reuses the kept cache of its own partition."],
  ["run_tests", { file: "Tests/OrvletEngineTests/CacheWarmModelTests.swift" }, "Test Suite 'CacheWarmModelTests': 6 passed, 0 failed, in 8.11 s"],
  ["search_code", { query: "hitRate" }, "orvlet-engine-cache-and-reasoning.md:61 EngineMonitor.swift:211"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineMonitor.swift" }, "requests, hits, misses, reusedTokens, promptTokens: MLX chat requests since the engine started."],
  ["list_directory", { path: "packages/desktop/native/orvlet-engine/bench" }, "bench.mjs qual-bench.mjs perf-matrix.mjs make-agent-replay-fixture.mjs (2 more entries)"],
  ["run_tests", { file: "Tests/OrvletEngineTests/EngineIdlePrefillRow2018Tests.swift" }, "Test Suite 'EngineIdlePrefillRow2018Tests': 3 passed, 0 failed, in 41.06 s"],
  ["search_code", { query: "contentionRule" }, "EngineBenchmarkEnvironment.swift:64 EngineBenchmarkEnvironmentRow2175Tests.swift:121"],
  ["read_file", { path: "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineBenchmarkEnvironment.swift" }, "contended when at least 3 idle samples show the device-wide GPU over 5%."],
  ["apply_patch", { path: "docs/parity-workstreams/receipts/k5b-20261029/2175/README.md", hunk: "@@ -1,3 +1,4 @@\n+Live waits: 112 s success and 300 s timeout, both recorded." }, "README.md now 41 lines."],
  ["run_tests", { file: "Tests/OrvletEngineTests/EngineBenchmarkEnvironmentRow2175Tests.swift" }, "Test Suite 'EngineBenchmarkEnvironmentRow2175Tests': 4 passed, 0 failed, in 0.01 s"],
  ["search_code", { query: "agentReplay" }, "EngineBenchmark.swift:276 EngineBenchmarkAgentReplay.swift:19"],
  ["list_directory", { path: "docs/parity-workstreams/receipts/k5b-20261029" }, "2172 2175 2243"],
];

// Each turn of a conversation is one recorded agent request: the full message list that request
// carried, so consecutive turns extend the previous one turn by turn (that is what makes the
// prompt cache reusable).
function buildConversation(id, request, rounds, finalAnswer, secondQuestion) {
  const history = [{ role: "system", content: system }, { role: "user", content: request }];
  const turns = [];
  turns.push({ conversation: id, messages: history.map((message) => ({ ...message })) });
  rounds.forEach(([name, args, note], index) => {
    const [assistant, result] = round(name, args, note);
    history.push(assistant, result);
    turns.push({ conversation: id, messages: history.map((message) => ({ ...message })) });
    if (index === rounds.length - 1) {
      history.push({ role: "assistant", content: finalAnswer });
    }
  });
  if (secondQuestion) {
    history.push({ role: "user", content: secondQuestion });
    turns.push({ conversation: id, messages: history.map((message) => ({ ...message })) });
  }
  return turns;
}

const mainTurns = buildConversation(
  "main",
  "Fix the flaky engine benchmark test that reports wrong cached-token counts. Work in the engine package and keep every receipt honest.",
  mainRounds,
  "Applied the fix: the cached-token counts now come from usage directly, and the rates are marked unavailable when the counts are missing. All engine benchmark tests pass.",
  "Second question: which spec section now owns the context-window benchmark pairs, and what does it say about rates whose counts are missing?",
);
const reviewTurns = buildConversation(
  "review",
  "Review the receipt changes on the k5b lane: check that the quiet-GPU wait and the context-window block are documented and proven.",
  reviewRounds,
  "Reviewed: both receipts are documented in the runtime-parity spec, the waits and the unavailable rules are proven by real-weight runs, and no personal identifiers appear in either receipt.",
);

// Interleave the two conversations turn by turn, main first, so the replay keeps two live cache
// partitions; the main conversation's final second-question turn ends the trace.
const turns = [];
for (let index = 0; index < Math.max(mainTurns.length, reviewTurns.length); index += 1) {
  if (mainTurns[index]) turns.push(mainTurns[index]);
  if (reviewTurns[index]) turns.push(reviewTurns[index]);
}

const fixture = {
  object: "orvlet.agentReplayFixture",
  version: "1",
  name: "agent-replay-coding-trace",
  note: "Recorded two-conversation coding trace for row 2243: 30 tool calls interleaved across two sessions plus a second question. Generated by bench/make-agent-replay-fixture.mjs; deterministic and local, no real user data.",
  conversations: [
    { id: "main", promptCacheKey: sessionKey("main session"), tools },
    { id: "review", promptCacheKey: sessionKey("review session"), tools },
  ],
  toolCalls: callCounter,
  // The second question is the main conversation's final recorded turn (the trace ends with it).
  secondQuestion: { conversation: "main", turn: turns.length - 1 },
  turns,
};

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(fixture, null, 1) + "\n");
console.log(`${output}: ${fixture.turns.length} turns, ${fixture.toolCalls} tool calls`);
