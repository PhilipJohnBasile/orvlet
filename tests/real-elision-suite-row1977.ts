// Real-model arm of row 1977 (specs/model-context-compaction.md, "Rule-based elision before
// clearing"): a real local model runs a small coding task in the real app runtime; the tool calls
// and tool outputs it actually produced are then replayed through the product's compaction policy
// with rule-based elision on and off, counting overflow failures and retained readable results.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-elision-suite-row1977.ts [out.json]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionEventType, type SessionEvent } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import { createConfig } from "../apps/orvlet-cli/packages/adapters/src/config/index.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import { createOrvletApp } from "../apps/orvlet-cli/packages/bootstrap/src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../apps/orvlet-cli/packages/bootstrap/src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-store.ts";
import { estimateMessageTokens } from "../apps/orvlet-cli/packages/core/src/compact/manual.ts";
import { maybeLocalMicrocompactMessages, type LocalMicrocompactMessage } from "../apps/orvlet-cli/packages/core/src/compact/microcompact.ts";
import { createRealModelHome, startRecordingProxy } from "./support/realLocalModel.ts";

const ENDPOINT = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!ENDPOINT) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen3-8b";
const MODEL_WINDOW = 32_768;
const REPLAY_WINDOW = 8_192;
const WORDS = ["harbor", "lantern", "gale", "schooner", "tide", "beacon", "fog", "keel", "reef", "gull", "anchor", "mast"];

const AGENTS = "# Project rules\n\n- When asked to read many files, call the Read tool once per file, in order, before replying. Never read several files with one shell command.\n- Keep every existing export and every existing test working.\n";
const FILES = Array.from({ length: 10 }, (_, index) => {
  const name = `notes/note-${index + 1}.txt`;
  const lines = Array.from({ length: 160 }, (_, line) => `Note ${index + 1}.${line}: the ${WORDS[(line + index) % 12]} by the ${WORDS[(line * 7 + 2) % 12]} was ${line % 2 ? "quiet" : "loud"} at ${line % 24}:00.`);
  return { name, body: `${lines.join("\n")}\n` };
});
const TARGET = `module.exports.double = function double(n) {\n  return n;\n};\n`;
const TEST = `const t = require("node:test");\nconst a = require("node:assert");\nconst m = require("./target.js");\nt("doubles", () => a.strictEqual(m.double(4), 8));\n`;
const PROMPTS = [
  "Read every note file in notes/ one at a time, in order (note-1.txt through note-10.txt). Do not edit anything yet. When all ten are read, reply with one short sentence.",
  "Open src/target.js and make double(n) return twice n. Keep the module export name. Do not touch the test file.",
  "Run `node --test` in the project and tell me whether it passed.",
];

const proxy = await startRecordingProxy(ENDPOINT);
const events: SessionEvent[] = [];
const home = await createRealModelHome(proxy.port, {
  modelIds: [MODEL],
  properties: { [MODEL]: { contextWindow: MODEL_WINDOW, promptProfile: "compact", supportsToolCall: true } },
  prefix: "orvlet-elision-real-",
});
await writeFile(join(home.workspace, "AGENTS.md"), AGENTS);
await mkdir(join(home.workspace, "notes"), { recursive: true });
await mkdir(join(home.workspace, "src"), { recursive: true });
for (const file of FILES) await writeFile(join(home.workspace, file.name), file.body);
await writeFile(join(home.workspace, "src", "target.js"), TARGET);
await writeFile(join(home.workspace, "src", "target.test.js"), TEST);
const providerRuntime = await startProcessProviderRegistryRuntime(home.env);
const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
const app = await createOrvletApp({
  env: home.env,
  version: "test",
  sessionStore: store,
  providerRegistry: providerRuntime.runtime.registryService,
  eventSink: { onSessionEvent: (event) => void events.push(event) },
  runtimeConfig: { modelStreaming: "off", workingDirectory: home.workspace, mode: "yolo" } as never,
});
let response = "";
let liveError: string | undefined;
try {
  for (const prompt of PROMPTS) {
    try {
      const result = await app.submitPrompt({ text: prompt });
      response = `${response}\n${String(result.response ?? "")}`.trim();
    } catch (error) {
      const raised = error as { code?: string; context?: unknown; message?: string };
      liveError = raised.code ? `${raised.code} ${JSON.stringify(raised.context ?? {})}` : String(raised.message ?? error);
      break;
    }
  }
} finally {
  await app.close();
  store.close();
  providerRuntime.dispose();
}
const steps: Array<{ name: string; input: Record<string, unknown>; output: string; isError?: boolean }> = [];
const pendingCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
for (const event of events) {
  const payload = event.payload as { toolName?: string; toolCallId?: string; input?: Record<string, unknown>; result?: { success?: boolean; content?: string } };
  if (event.type === SessionEventType.ToolCallScheduled && payload.toolCallId && payload.toolName) pendingCalls.set(payload.toolCallId, { name: payload.toolName, input: payload.input ?? {} });
  if (event.type === SessionEventType.ToolCallResult && payload.toolCallId) {
    const call = pendingCalls.get(payload.toolCallId);
    if (call) steps.push({ name: call.name, input: call.input, output: String(payload.result?.content ?? ""), isError: payload.result?.success === false });
  }
}
const transcript = (subset: typeof steps): LocalMicrocompactMessage[] => {
  const messages: LocalMicrocompactMessage[] = [{ role: "user", content: PROMPTS.join("\n") }];
  subset.forEach((step, index) => {
    const id = `call_${index + 1}`;
    messages.push({ role: "assistant", content: "", toolCalls: [{ id, name: step.name, input: step.input }] });
    messages.push({ role: "tool", toolCallId: id, toolName: step.name, content: step.output, ...(step.isError ? { isError: true } : {}) } as LocalMicrocompactMessage);
  });
  return messages;
};
function replaySteps(stepsToReplay: typeof steps, elision: boolean) {
  let overflows = 0;
  let readable = 0;
  let elided = 0;
  let cleared = 0;
  let maxTokens = 0;
  for (let count = 1; count <= stepsToReplay.length; count += 1) {
    const result = maybeLocalMicrocompactMessages({
      config: { thresholdTokens: Math.floor(REPLAY_WINDOW * 0.9), minTokenSavings: 10, elision: { enabled: elision } },
      messages: transcript(stepsToReplay.slice(0, count)),
    });
    const tokens = estimateMessageTokens(result.messages);
    maxTokens = Math.max(maxTokens, tokens);
    if (tokens > REPLAY_WINDOW) overflows += 1;
    if (result.payload?.elision) elided += result.payload.elision.supersededCount + result.payload.elision.repeatedCount + result.payload.elision.trimmedCount;
    cleared += result.payload?.clearedMessageCount ?? 0;
    readable = result.messages.filter((message) => message.role === "tool" && !String(message.content).startsWith("[")).length;
  }
  return { overflows, readable, elided, cleared, maxTokens };
}
const on = replaySteps(steps, true);
const off = replaySteps(steps, false);
const report = {
  row: 1977,
  model: MODEL,
  modelWindow: MODEL_WINDOW,
  replayWindow: REPLAY_WINDOW,
  prompts: PROMPTS,
  live: { answered: response.trim().length > 0, requests: proxy.exchanges.length, toolSteps: steps.length, error: liveError ?? null, toolNames: [...new Set(steps.map((step) => step.name))], maxPromptTokens: Math.max(0, ...proxy.exchanges.map((exchange) => exchange.promptTokens ?? 0)) },
  stepLengths: steps.map((step) => step.output.length),
  measured: { elisionOn: on, elisionOff: off },
};
const text = JSON.stringify(report, null, 2);
console.log(JSON.stringify({ live: report.live, measured: report.measured }));
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
await proxy.close();
await home.cleanup();
process.exit(0);
