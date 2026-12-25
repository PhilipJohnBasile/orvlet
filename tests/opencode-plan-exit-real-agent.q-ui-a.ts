// Row 3095 real-agent run, agent-initiated change: a real `opencode acp` (decoy HOME) in Plan mode is served by a scripted
// loopback model (no cloud, no account) that answers with the agent's own plan_exit tool call. Real opencode runs the tool,
// leaves plan mode by itself and announces the new mode to Orvlet, whose menu follows. No request from Orvlet changes the mode.
// Run: tsx tests/opencode-plan-exit-real-agent.q-ui-a.ts <out.json>
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpExternalAgent } from "../apps/orvlet-cli/packages/adapters/src/external-agent/acp-external-agent.ts";
import { AGENT_LAUNCHER_TARGETS } from "../packages/shared/src/agent-launchers.ts";
import { buildLaunchCommandWithHarnessFolders } from "../packages/services/src/agent-launchers/agentLauncherHarnessFiles.ts";

const out = process.argv[2];
if (!out) throw new Error("usage: <out.json>");
const toolSets: string[][] = [];
let called = false;
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "scripted", object: "model" }] })); return; }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { messages: Array<{ role: string }>; tools?: Array<{ function?: { name?: string } }> };
  const names = (body.tools ?? []).map((t) => t.function?.name ?? "");
  toolSets.push(names);
  const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const exit = names.find((n) => /plan_exit|plan-exit/u.test(n));
  if (exit && !called && body.messages.at(-1)?.role !== "tool") {
    called = true;
    res.end(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: exit, arguments: JSON.stringify({}) } }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n");
  } else {
    res.end(chunk({ role: "assistant", content: "Plan finished." }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
const root = await mkdtemp(join(tmpdir(), "oc-planexit-"));
const project = join(root, "project");
const home = join(root, "decoy-home");
await mkdir(project, { recursive: true });
await mkdir(home, { recursive: true });
const target = (AGENT_LAUNCHER_TARGETS as any).find((x: any) => x.id === "opencode");
const built = await buildLaunchCommandWithHarnessFolders({ base: join(root, "orvlet-base"), target, endpoint: { base: `http://127.0.0.1:${port}/v1` } as any, model: "scripted" });
const config = JSON.parse(built.env.OPENCODE_CONFIG_CONTENT ?? "{}");
config.model = "orvlet-local/scripted";
const env = { ...process.env, HOME: home, ...built.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_EXPERIMENTAL_PLAN_MODE: "1" } as Record<string, string>;
const agent = new AcpExternalAgent({
  binding: { version: 1, agentId: "opencode", title: "OpenCode", useWorktree: false },
  workspacePath: project,
  resolveLaunch: async () => ({ command: "opencode", args: ["acp"], env, installHint: "" }),
  directoryExists: async () => true,
  clientVersion: "q-ui-a",
});
const report: Record<string, any> = { home: "decoy (empty)", model: "scripted loopback (no cloud)", announced: [], passed: false };
const mode = (view: any) => view.options.find((o: any) => o.id === "mode")?.currentValue;
let ours = true;
agent.subscribeSessionOptions((view) => report.announced.push({ byOrvlet: ours, mode: mode(view) }));
try {
  await agent.discoverSessionOptions();
  await agent.setSessionOption("mode", "plan");
  ours = false;
  const texts: string[] = [];
  await agent.runTurn({ prompt: [{ type: "text", text: "Plan a README, then leave plan mode." }], cwd: project, signal: AbortSignal.timeout(120_000), handlers: { onUpdate: (u: any) => { if (u.type === "text") texts.push(u.text); }, onNotice: () => undefined, requestPermission: async () => "allow_once" } });
  report.text = texts.join("").slice(0, 200);
  report.toolsOffered = [...new Set(toolSets.flat())].sort();
  report.finalMode = mode(agent.sessionOptions());
  report.agentAnnouncedBuild = report.announced.some((a: any) => !a.byOrvlet && a.mode === "build");
  report.passed = report.agentAnnouncedBuild && report.finalMode === "build";
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  report.toolsOffered = [...new Set(toolSets.flat())].sort();
} finally {
  await agent.close();
  server.close();
  await writeFile(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}
