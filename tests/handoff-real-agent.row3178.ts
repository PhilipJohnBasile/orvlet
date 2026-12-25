// Row 3178, real-agent run: a real `opencode acp` (its own process, on an Orvlet-owned harness folder and a decoy HOME)
// takes over a task through Orvlet's own AcpExternalAgent. The handoff leaves messages out, so Orvlet offers it the scoped
// `orvlet-task-history` MCP server; the agent calls read_transcript and quotes an omitted message back.
// The model is a loopback OpenAI-compatible server on this Mac that scripts one tool call and one answer (a local model, not a
// cloud one); everything else is real: the agent, the ACP session, the MCP server process and the handoff selection.
// Real-model variant: set ORVLET_REAL_MODEL_ENDPOINT (an OpenAI-compatible /v1 base, e.g. llama-server on Qwen3-8B Q8) and
// ORVLET_REAL_MODEL_ID; the loopback then only records and forwards, so the model itself must choose to call read_transcript
// and quote the omitted message. The scripted mode stays as the deterministic control.
// Run: lane.sh gpu q-model-a2 -- pnpm exec tsx tests/handoff-real-agent.row3178.ts <outDir>
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MessageWithParts } from "@orvlet/contracts";
import { AcpExternalAgent } from "../apps/orvlet-cli/packages/adapters/src/external-agent/acp-external-agent.ts";
import { buildHandoffTranscriptMcpServer } from "../apps/orvlet-cli/packages/bootstrap/src/app/external-agent-mcp-server.ts";
import { selectAiHandoff } from "../apps/orvlet-cli/packages/core/src/runtime/methods/ai-handoff-selection.ts";
import { AGENT_LAUNCHER_TARGETS } from "../packages/shared/src/agent-launchers.ts";
import { buildLaunchCommandWithHarnessFolders } from "../packages/services/src/agent-launchers/agentLauncherHarnessFiles.ts";

const REAL_ENDPOINT = process.env.ORVLET_REAL_MODEL_ENDPOINT;
const MODEL_ID = REAL_ENDPOINT ? (process.env.ORVLET_REAL_MODEL_ID ?? "local") : "flint";
const out = process.argv[2];
if (!out) throw new Error("usage: <outDir>");
await mkdir(out, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "oc-row3178-"));
const project = join(root, "project");
await mkdir(project, { recursive: true });
const home = join(root, "home");
await mkdir(home, { recursive: true });
const TASK_ID = "task-row3178";
const MARKER = "OMITTED-LEDGER-7731";

// A task whose middle message is too long for a 2,000 character handoff and so is left out whole.
const filler = (tag: string) => `${tag} ${"lorem ipsum dolor sit amet ".repeat(34)}`;
const msg = (id: string, role: "user" | "assistant", text: string): MessageWithParts =>
  ({ info: { id, role, sessionID: TASK_ID, time: { created: 1 } }, parts: [{ id: `${id}-p`, type: "text", text, messageID: id, sessionID: TASK_ID }] }) as unknown as MessageWithParts;
const history = [
  msg("m1", "user", "Original request: audit the invoices."),
  msg("m2", "assistant", `${MARKER} the audit found invoice 4412 duplicated twice. ${filler("MIDDLE-ONE")}`),
  msg("m3", "user", filler("MIDDLE-TWO")),
  msg("m4", "assistant", filler("NEWEST")),
];

const requests: Array<{ tools: string[]; roles: string[]; lastRole: string }> = [];
const toolResults: string[] = [];
const transcript: Array<{ role: string; text: string }> = [];
const toolDefs: Record<string, string> = {};
let sawCatalog = false;
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  if (req.method === "POST" && (req.url ?? "").endsWith("/chat/completions")) {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
    const toolNames = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
    for (const tool of (body.tools ?? []) as Array<{ function?: { name?: string; description?: string } }>) if (tool.function?.name && !toolDefs[tool.function.name]) toolDefs[tool.function.name] = (tool.function.description ?? "").slice(0, 6000);
    const last = body.messages.at(-1);
    requests.push({ tools: toolNames, roles: body.messages.map((m) => m.role), lastRole: last?.role ?? "" });
    const allText = JSON.stringify(body.messages);
    if (toolNames.length && !toolDefs.__system) toolDefs.__system = JSON.stringify(body.messages.filter((m) => m.role === "system")).slice(0, 12000);
    const systemText = JSON.stringify(body.messages.filter((m) => m.role === "system"));
    if (/orvlet-task-history/u.test(systemText) && /read_transcript/u.test(systemText)) sawCatalog = true;
    const viaCodeMode = toolNames.includes("execute") && /orvlet-task-history/u.test(systemText);
    for (const m of body.messages) if (m.role === "tool") { const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content); if (!toolResults.includes(text)) toolResults.push(text); }
    if (REAL_ENDPOINT) {
      // Real-model mode: forward untouched; the model decides everything.
      transcript.push({ role: "request", text: `${body.messages.length} messages; tools: ${toolNames.join(",")}; last ${last?.role}: ${JSON.stringify(last?.content).slice(0, 300)}` });
      const upstream = await fetch(`${REAL_ENDPOINT}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      const text = await upstream.text();
      transcript.push({ role: "response", text: text.replace(/data: /gu, "").slice(0, 600) });
      res.end(text);
      return;
    }
    // opencode 2.x lists MCP tools in a Code Mode catalog and runs them through its `execute` tool.
    const reader = toolNames.find((name) => name.endsWith("read_transcript")) ?? (viaCodeMode ? "execute" : undefined);
    const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "flint", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let events: string;
    if (last?.role === "tool") {
      const result = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
      const line = result.split("\\n").find((l) => l.includes(MARKER)) ?? result;
      events = chunk({ role: "assistant", content: `The omitted message says: ${line.replace(/\\"/g, '"').slice(0, 200)}` }, null) + chunk({}, "stop");
    } else if (reader && body.tools && /task_id/u.test(allText) && /read_transcript/u.test(allText)) {
      const args = JSON.stringify(reader === "execute" ? { code: `return await tools["orvlet-task-history"]["read_transcript"]({ task_id: "${TASK_ID}" });` } : { task_id: TASK_ID });
      events = chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: reader, arguments: args } }] }, null) + chunk({}, "tool_calls");
    } else {
      events = chunk({ role: "assistant", content: "Ok." }, null) + chunk({}, "stop");
    }
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", object: "chat.completion", created: 1, model: "flint", choices: [{ index: 0, message: { role: "assistant", content: "Ok." }, finish_reason: "stop" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events}data: [DONE]\n\n`);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ data: [{ id: "flint", object: "model" }] }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;

const target = (AGENT_LAUNCHER_TARGETS as any).find((x: any) => x.id === "opencode");
const built = await buildLaunchCommandWithHarnessFolders({ base: join(root, "orvlet-base"), target, endpoint: { base: `http://127.0.0.1:${port}/v1` } as any, model: MODEL_ID });
const config = JSON.parse(built.env.OPENCODE_CONFIG_CONTENT ?? "{}");
config.model = `orvlet-local/${MODEL_ID}`;
const env = { ...process.env, HOME: home, ...built.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } as Record<string, string>;
// Bundle the `mcp serve` entry once (fast start-up, no loader); the agent runs the resulting file like the packaged CLI.
const mcpScript = join(root, "orvlet-mcp-serve.cjs");
const esbuild = resolve("node_modules/tsx/node_modules/esbuild/bin/esbuild");
const bundled = spawnSync(esbuild, ["tests/support-mcp-serve-entry.row3178.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${mcpScript}`, "--log-level=error"], { encoding: "utf8" });
if (bundled.status !== 0) throw new Error(`could not bundle the mcp serve entry: ${bundled.stderr}`);

const agent = new AcpExternalAgent({
  binding: { version: 1, agentId: "opencode", title: "OpenCode", useWorktree: false },
  workspacePath: project,
  resolveLaunch: async () => ({ command: "opencode", args: ["acp"], env, installHint: "Install opencode." }),
  directoryExists: async () => true,
  clientVersion: "row3178",
  handoffReaderServer: (snapshotFile, label) => buildHandoffTranscriptMcpServer({ snapshotFile, title: label, env: { ORVLET_MCP_SERVER_SCRIPT: mcpScript }, execPath: process.execPath }),
});

const report: Record<string, unknown> = { mode: REAL_ENDPOINT ? `real model ${MODEL_ID} at ${REAL_ENDPOINT}` : "scripted loopback model (control)", agent: spawnSync("opencode", ["--version"], { encoding: "utf8" }).stdout.trim(), checks: [] as string[], passed: false };
let answer = "";
try {
  // First selection without the tool: the hint must not promise it. Then offer, and select again.
  const without = selectAiHandoff(history, { budgetChars: 2000, taskId: TASK_ID });
  if (!without.omittedLines?.length) throw new Error("expected the 2,000 character handoff to leave a message out");
  if (/read_transcript/u.test(without.text ?? "")) throw new Error("the hint named the tool before it was offered");
  const offered = await agent.offerHandoffTranscript({ taskId: TASK_ID, title: "Earlier messages of this task", messages: without.omittedLines });
  if (!offered) throw new Error("the agent was not offered the tool");
  const selection = selectAiHandoff(history, { budgetChars: 2000, taskId: TASK_ID, readTool: true });
  if (!/your read_transcript tool \(task_id task-row3178\)/u.test(selection.text ?? "")) throw new Error("the hint is missing once the tool is offered");
  const prompt = [{ type: "text" as const, text: selection.text! }, { type: "text" as const, text: `Use your read_transcript tool to read the messages left out above, then tell me what the audit found about invoice 4412.` }];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  // Diagnostic (ORVLET_HANDOFF_WARMUP=1): a plain first turn lets the agent finish connecting its MCP servers, which shows
  // whether a missing tool at the first prompt is a start-up race rather than a refusal.
  if (process.env.ORVLET_HANDOFF_WARMUP === "1") {
    await agent.runTurn({ prompt: [{ type: "text", text: "Reply with the single word OK." }], cwd: project, signal: controller.signal, handlers: { onUpdate: () => undefined, onNotice: () => undefined, onAgentNotice: () => undefined, requestPermission: async () => "allow_once" } as any });
    report.warmupRequests = requests.length;
  }
  const permissions: string[] = [];
  const result = await agent.runTurn({
    prompt,
    cwd: project,
    signal: controller.signal,
    handlers: {
      onUpdate: (update: any) => { if (update.type === "text") answer += update.text; },
      onNotice: () => undefined,
      onAgentNotice: () => undefined,
      requestPermission: async (request: any) => { permissions.push(String(request?.title ?? request?.toolCall?.title ?? "permission")); return "allow_once"; },
    } as any,
  });
  clearTimeout(timer);
  report.stopReason = result.stopReason;
  report.permissions = permissions;
  const omittedInPrompt = prompt.some((block) => block.text.includes(MARKER));
  if (omittedInPrompt) throw new Error("the omitted message was in the prompt, so the run proves nothing");
  if (!sawCatalog && !requests.some((r) => r.tools.some((name) => name.endsWith("read_transcript")))) throw new Error(`the model was never offered read_transcript: ${JSON.stringify(requests.map((r) => r.tools))}`);
  const orvletTools = [...new Set(requests.flatMap((r) => r.tools))].filter((name) => /orvlet|task-history|start_task|list_workspaces|get_task/u.test(name));
  report.orvletToolsOffered = orvletTools;
  if (orvletTools.some((name) => !name.endsWith("read_transcript"))) throw new Error(`more than read_transcript was offered: ${orvletTools.join(",")}`);
  if (!toolResults.some((r) => r.includes(MARKER))) throw new Error(`the tool result never carried the omitted message: ${JSON.stringify(toolResults).slice(0, 300)}`);
  // The omitted message holds one fact the prompt never states ("duplicated twice"). A model may quote the marker token or
  // restate that fact; either shows the answer came from the omitted message, and the receipt says which.
  report.quotedMarker = answer.includes(MARKER);
  report.restatedFact = /duplicated twice/iu.test(answer);
  if (!report.quotedMarker && !report.restatedFact) throw new Error(`the agent's answer does not use the omitted message: ${answer.slice(0, 300)}`);
  (report.checks as string[]).push(REAL_ENDPOINT ? "the real model chose read_transcript, got the omitted message and quoted it" : "opencode was offered only read_transcript, called it for the task, got the omitted message and quoted it");
  report.answer = answer.slice(0, 400);
  report.passed = true;
} finally {
  await agent.close().catch(() => undefined);
  server.close();
  report.modelRequests = requests.length;
  report.toolDefs = { execute: toolDefs.execute, system: toolDefs.__system, names: Object.keys(toolDefs) };
  if (REAL_ENDPOINT) report.transcript = transcript.slice(0, 40);
  await writeFile(join(out, "receipt.json"), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify(report, null, 2));
process.exit(report.passed ? 0 : 1);
