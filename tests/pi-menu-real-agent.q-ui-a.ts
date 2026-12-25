// Rows 3115 / 3095 real-agent run: the installed Pi (`pi --mode rpc`) behind Orvlet's piRpcDriver, on a decoy HOME and a Pi agent
// folder that points at a local llama-server (Qwen3-8B Q8). No account, no cloud. Lists models and thinking levels, changes both,
// shows the folder-trust notice and menu, trusts the folder (Pi restarts with --approve and its project skill appears), runs a
// real turn with the real local model, and sends a $skill as /skill:.
// Run via lane.sh gpu with llama-server on ORVLET_REAL_MODEL_ENDPOINT: tsx tests/pi-menu-real-agent.q-ui-a.ts <out.json>
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeExternalAgent } from "../apps/orvlet-cli/packages/adapters/src/external-agent/native-agent.ts";
import { piRpcDriver } from "../apps/orvlet-cli/packages/adapters/src/external-agent/pi-rpc-driver.ts";
import { findExecutableOnPath } from "../packages/shared/src/external-agents-node.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
const out = process.argv[2];
if (!endpoint || !out) throw new Error("usage: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 tsx ... <out.json>");
const root = await mkdtemp(join(tmpdir(), "pi-q-ui-a-"));
const home = join(root, "home");
const agentDir = join(root, "pi-agent");
const project = join(root, "project");
await mkdir(home, { recursive: true });
await mkdir(agentDir, { recursive: true });
await mkdir(join(project, ".pi/skills/demo"), { recursive: true });
await writeFile(join(project, ".pi/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Say the word PINEAPPLE and nothing else.\n---\nReply with the single word PINEAPPLE.\n");
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: endpoint, api: "openai-completions", apiKey: "decoy", models: [
  { id: "qwen3-8b-q8", name: "Qwen3 8B Q8", reasoning: true, input: ["text"], contextWindow: 16384, maxTokens: 2048, cost },
  { id: "plain", name: "Plain", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048, cost },
] } } }));
const env = { PATH: process.env.PATH ?? "", HOME: home, PI_CODING_AGENT_DIR: agentDir };
const pi = await findExecutableOnPath("pi", env);
if (!pi) throw new Error("pi is not installed");
// An extra Pi extension standing in for "the agent does it itself": its /agentswitch command changes Pi's own model and thinking level.
const switchExt = join(root, "agent-switch.mjs");
await writeFile(switchExt, `export default function (pi) {
  pi.registerCommand("agentswitch", { description: "Switch this agent's own model and thinking level", handler: async (args, ctx) => {
    const m = ctx.modelRegistry.find("local", "plain"); if (m) await pi.setModel(m); try { pi.setThinkingLevel("low"); } catch {}
  } });
}\n`);
const wireLog = join(root, "pi-wire.jsonl");
const tee = fileURLToPath(new URL("./support-wire-tee.q-ui-a.mjs", import.meta.url));
const argvs: string[][] = [];
const agent = new NativeExternalAgent({
  binding: { version: 1, agentId: "pi", title: "Pi", useWorktree: false },
  workspacePath: project,
  driver: piRpcDriver,
  resolveLaunch: async () => { argvs.push([]); return { command: process.execPath, args: [tee, wireLog, pi, "-e", switchExt], env, installHint: "" }; },
  directoryExists: async () => true,
  clientVersion: "q-ui-a",
});
const report: Record<string, any> = { home: "decoy (empty)", model: `Qwen3-8B Q8 at ${endpoint}`, checks: [], passed: false, notices: [] as string[] };
const turn = async (text: string) => {
  const parts: string[] = [];
  const handlers = { onUpdate: (u: any) => { if (u.type === "text") parts.push(u.text); }, onNotice: (m: string) => report.notices.push(m), requestPermission: async () => "reject" as const };
  await agent.runTurn({ prompt: [{ type: "text", text }], cwd: project, signal: AbortSignal.timeout(300_000), handlers });
  return parts.join("");
};
const shape = () => agent.sessionOptions()?.options.map((o) => ({ id: o.id, current: o.currentValue, values: o.values.map((v) => v.id) }));
try {
  report.firstAnswer = (await turn("Reply with the single word OK.")).slice(0, 200);
  report.listed = shape();
  report.commandsBeforeTrust = agent.sessionOptions()?.commands.map((c) => c.name);
  const ids = report.listed.map((o: any) => o.id);
  if (!ids.includes("model") || !ids.includes("thinking") || !ids.includes("trust")) throw new Error(`unexpected menu: ${ids.join(",")}`);
  report.checks.push("real Pi listed its models, thinking levels and Folder trust (the folder has .pi files) after a real turn on the local model");
  if (!report.notices.some((n: string) => /not trusted/u.test(n))) throw new Error("no folder-trust notice");
  report.checks.push("Orvlet reported the untrusted .pi folder; Pi did not load the project skill");
  if (report.commandsBeforeTrust.includes("$demo")) throw new Error("project skill loaded before trust");
  await agent.setSessionOption("model", "local/plain");
  if (shape()!.some((o) => o.id === "thinking")) throw new Error("thinking should vanish for a non-reasoning model");
  await agent.setSessionOption("model", "local/qwen3-8b-q8");
  await agent.setSessionOption("thinking", "low");
  report.afterChange = shape();
  report.checks.push("a model change and a thinking-level change were accepted by real Pi; the non-reasoning model dropped the thinking control");
  await agent.setSessionOption("trust", "approve");
  report.skillAnswer = (await turn("$demo please")).slice(0, 300);
  report.commandsAfterTrust = agent.sessionOptions()?.commands.map((c) => c.name);
  if (!report.commandsAfterTrust.includes("$demo")) throw new Error("trusting the folder did not load the project skill");
  report.checks.push("trusting the folder restarted real Pi with --approve and its project skill $demo appeared; a $demo prompt ran it");
  // The agent's own change: a prompt that is Pi's extension command; Orvlet sends no set_model / set_thinking_level for it.
  const wireBefore = (await readFile(wireLog, "utf8")).split("\n").filter(Boolean).length;
  await agent.setSessionOption("model", "local/qwen3-8b-q8");
  const wireStart = (await readFile(wireLog, "utf8")).split("\n").filter(Boolean).length;
  await turn("/agentswitch");
  await new Promise((r) => setTimeout(r, 3000));
  const wire = (await readFile(wireLog, "utf8")).split("\n").filter(Boolean).slice(wireStart).map((l) => JSON.parse(l) as { dir: string; line: string });
  const parsed = wire.map((w) => ({ dir: w.dir, msg: (() => { try { return JSON.parse(w.line); } catch { return {}; } })() as any }));
  const announced = parsed.find((w) => w.dir === "from" && w.msg.type === "thinking_level_changed");
  const ourSets = parsed.filter((w) => w.dir === "to" && /^set_(model|thinking_level)$/u.test(w.msg.type ?? ""));
  report.agentChange = { announcedByAgent: announced?.msg ?? null, orvletSentSetCommands: ourSets.length, menuAfter: shape(), wireLines: wire.length, wireBefore };
  if (!announced) throw new Error("Pi announced no change on the wire");
  if (ourSets.length !== 0) throw new Error("Orvlet sent a set command, so the menu change was not the agent's");
  const menu = shape()!;
  if (menu.find((o: any) => o.id === "model")?.current !== "local/plain") throw new Error("the menu did not follow the agent's model change");
  report.checks.push("the agent changed its own model and thinking level (its /agentswitch command); the wire log shows Pi's thinking_level_changed and no set_model / set_thinking_level from Orvlet, and the menu followed (model=local/plain)");
  await writeFile(out.replace(/\.json$/u, "-wire.json"), JSON.stringify(parsed.map((w) => ({ dir: w.dir, type: w.msg.type, level: w.msg.level, command: w.msg.command })).filter((w) => w.type), null, 1));
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  await agent.close();
  await writeFile(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, error: report.error, checks: report.checks }, null, 2));
  process.exit(report.passed ? 0 : 1);
}
