// Row 3095 real-agent run: a real `opencode acp` (decoy HOME, Orvlet-owned harness config) behind Orvlet's AcpExternalAgent.
// A real local model (llama-server, Qwen3-8B Q8, --jinja) serves the turns: no cloud, no account. Records what the agent
// lists (models, modes), a change Orvlet sends, and every change the AGENT announces on its own (config_option_update).
// Run: lane.sh gpu q-ui-a -- bash <c2-style wrapper starting llama-server> ; node --import tsx tests/opencode-menu-real-agent.q-ui-a.ts <out.json>
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpExternalAgent } from "../apps/orvlet-cli/packages/adapters/src/external-agent/acp-external-agent.ts";
import { AGENT_LAUNCHER_TARGETS } from "../packages/shared/src/agent-launchers.ts";
import { buildLaunchCommandWithHarnessFolders } from "../packages/services/src/agent-launchers/agentLauncherHarnessFiles.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
const modelId = process.env.ORVLET_REAL_MODEL_ID ?? "qwen3-8b-q8";
const out = process.argv[2];
if (!endpoint || !out) throw new Error("usage: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 tsx ... <out.json>");
const root = await mkdtemp(join(tmpdir(), "oc-q-ui-a-"));
const project = join(root, "project");
const home = join(root, "decoy-home");
await mkdir(project, { recursive: true });
await mkdir(home, { recursive: true });
const target = (AGENT_LAUNCHER_TARGETS as any).find((x: any) => x.id === "opencode");
const built = await buildLaunchCommandWithHarnessFolders({ base: join(root, "orvlet-base"), target, endpoint: { base: endpoint } as any, model: modelId });
const config = JSON.parse(built.env.OPENCODE_CONFIG_CONTENT ?? "{}");
config.model = `orvlet-local/${modelId}`;
const env = { ...process.env, HOME: home, ...built.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...(process.env.OC_PLAN_EXIT === "1" ? { OPENCODE_EXPERIMENTAL_PLAN_MODE: "1" } : {}) } as Record<string, string>;
const agent = new AcpExternalAgent({
  binding: { version: 1, agentId: "opencode", title: "OpenCode", useWorktree: false },
  workspacePath: project,
  resolveLaunch: async () => ({ command: "opencode", args: ["acp"], env, installHint: "Install opencode." }),
  directoryExists: async () => true,
  clientVersion: "q-ui-a",
});
const show = (view: { options: Array<{ id: string; currentValue: string; values: Array<{ id: string }> }>; commands: unknown[] } | undefined) =>
  view && { options: view.options.map((o) => ({ id: o.id, current: o.currentValue, values: o.values.map((v) => v.id) })), commands: view.commands.length };
const report: Record<string, any> = { agent: spawnSync("opencode", ["--version"], { encoding: "utf8" }).stdout.trim(), model: `${modelId} at ${endpoint}`, home: "decoy (empty)", announced: [], checks: [], passed: false };
let phase = "discover";
agent.subscribeSessionOptions((view) => report.announced.push({ phase, at: Date.now(), view: show(view) }));
try {
  const listed = await agent.discoverSessionOptions();
  report.listed = show(listed);
  const modes = listed.options.find((o) => o.id === "mode");
  const models = listed.options.find((o) => o.id === "model");
  if (!modes?.values.length || !models?.values.length) throw new Error("the agent listed no models or no modes");
  if (!models.values.some((v) => v.id === `orvlet-local/${modelId}`)) throw new Error("the local model is not listed");
  report.checks.push("the real agent listed its models (including the local one) and its modes before any message, with no prompt");
  phase = "set-mode";
  const planned = await agent.setSessionOption("mode", "plan");
  if (planned.options.find((o) => o.id === "mode")?.currentValue !== "plan") throw new Error("mode did not change to plan");
  report.checks.push("a mode change was sent and the agent confirmed it (mode=plan)");
  phase = "set-model";
  const chosen = await agent.setSessionOption("model", `orvlet-local/${modelId}`);
  if (chosen.options.find((o) => o.id === "model")?.currentValue !== `orvlet-local/${modelId}`) throw new Error("model did not change");
  await agent.setSessionOption("mode", "build");
  report.checks.push("a model change was sent and the agent confirmed it");
  phase = "turn";
  const updates: string[] = [];
  const result = await agent.runTurn({
    prompt: [{ type: "text", text: "Reply with the single word OK." }],
    cwd: project,
    signal: AbortSignal.timeout(300_000),
    handlers: { onUpdate: (u: any) => { if (u.type === "text") updates.push(u.text); }, onNotice: () => undefined, requestPermission: async () => "reject" },
  });
  report.turn = { stopReason: result.stopReason, text: updates.join("").slice(0, 200) };
  report.checks.push("the real local model answered a turn in the same session with the chosen options");
  // The agent itself changes its mode: in Plan it leaves plan mode on its own when its plan is ready (plan_exit), which it
  // announces without any request from Orvlet. Recorded either way; it is a real local model's choice.
  if (process.env.OC_PLAN_EXIT === "1") {
    await agent.setSessionOption("mode", "plan");
    phase = "plan-turn";
    const before = report.announced.length;
    const plan: string[] = [];
    await agent.runTurn({
      prompt: [{ type: "text", text: "You are in plan mode. Plan in two short bullet points how to add a README.md, then call the plan_exit tool to leave plan mode." }],
      cwd: project,
      signal: AbortSignal.timeout(400_000),
      handlers: { onUpdate: (u: any) => { if (u.type === "text") plan.push(u.text); }, onNotice: () => undefined, requestPermission: async () => "allow_once" },
    });
    const modes = report.announced.slice(before).map((a: any) => a.view.options.find((o: any) => o.id === "mode")?.current);
    report.planTurn = { text: plan.join("").slice(0, 300), modesAnnounced: modes, agentLeftPlan: modes.includes("build") };
    if (report.planTurn.agentLeftPlan) report.checks.push("the agent itself left plan mode (plan_exit) and announced it; the menu followed without any request");
  }
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  await agent.close();
  await writeFile(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, error: report.error, announced: report.announced.length, checks: report.checks }, null, 2));
  process.exit(report.passed ? 0 : 1);
}
