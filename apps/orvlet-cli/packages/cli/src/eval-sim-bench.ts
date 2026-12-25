// `orvlet eval --multi-turn-bench` and `--delegation-bench` (specs/multi-turn-eval.md,
// specs/delegation-eval.md): run the shipped task sets with the scripted reference agents.
// No model, network beyond loopback, or product tool runs.
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";
import {
  DELEGATION_SCENARIOS, buildDelegationReport, createOpenAiDelegationAgent, referenceMainAgent, runDelegationScenario, scriptedSubagent, startFixtureMcpServers,
} from "./eval-delegation/index.js";
import { loadRouting, saveRouting, shootoutToFinished } from "./finished-work-routing/index.js";
import { formatShootoutTable, parseEndpoint, runShootout } from "./eval-shootout/index.js";
import {
  MULTI_TURN_TASKS, buildMultiTurnReport, createDiskWorkspace, createOpenAiCodingAgent, loopbackBenchEndpoint, modelUser, referenceAgent, runMultiTurnTask, scriptedUser,
} from "./eval-multi-turn/index.js";

interface SimValues {
  "multi-turn-bench"?: boolean;
  "delegation-bench"?: boolean;
  shootout?: boolean;
  "shootout-endpoint"?: string[];
  "shootout-repo"?: string;
  "shootout-task"?: string[];
  "route-learn"?: boolean;
  json?: boolean;
  out?: string;
  cwd?: string;
}

export async function runMultiTurnBench() {
  const endpoint = process.env.ORVLET_MULTI_TURN_BENCH_ENDPOINT;
  const base = endpoint ? loopbackBenchEndpoint(endpoint) : undefined;
  const model = process.env.ORVLET_MULTI_TURN_BENCH_MODEL ?? "local";
  const results = [];
  const usage = { promptTokens: 0, completionTokens: 0, requests: 0, toolCalls: 0 };
  const complete = base
    ? async (prompt: string): Promise<string> => {
        const response = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.2, max_tokens: 300, chat_template_kwargs: { enable_thinking: false } }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`The simulated-user endpoint answered ${response.status}.`);
        const body = (await response.json()) as { choices: Array<{ message: { content?: string | null } }> };
        return body.choices[0]?.message?.content ?? "";
      }
    : undefined;
  for (const task of MULTI_TURN_TASKS) {
    const workspace = await createDiskWorkspace();
    try {
      const realAgent = base ? createOpenAiCodingAgent({ endpoint: base, model }) : undefined;
      const agent = realAgent ?? referenceAgent(task);
      const user = complete ? modelUser(complete) : scriptedUser;
      results.push(await runMultiTurnTask(task, user, agent, workspace));
      if (realAgent) {
        usage.promptTokens += realAgent.usage.promptTokens;
        usage.completionTokens += realAgent.usage.completionTokens;
        usage.requests += realAgent.usage.requests;
        usage.toolCalls += realAgent.usage.toolCalls;
      }
    } finally {
      await workspace.dispose();
    }
  }
  const report = buildMultiTurnReport(results);
  return base ? { ...report, model: { endpoint: "loopback OpenAI-compatible", model, user: "model", agent: "model", ...usage } } : report;
}

/** ORVLET_DELEGATION_BENCH_ENDPOINT=http://127.0.0.1:<port>/v1 swaps the scripted main agent for a real local model. */
export async function runDelegationBench() {
  const endpoint = process.env.ORVLET_DELEGATION_BENCH_ENDPOINT;
  const agent = endpoint ? createOpenAiDelegationAgent({ endpoint, model: process.env.ORVLET_DELEGATION_BENCH_MODEL }) : referenceMainAgent;
  const mcp = await startFixtureMcpServers();
  try {
    const results = [];
    for (const scenario of DELEGATION_SCENARIOS) results.push(await runDelegationScenario(scenario, agent, mcp, scriptedSubagent));
    return buildDelegationReport(results);
  } finally {
    await mcp.close();
  }
}

export async function runSimBenchIfRequested(
  ctx: RunContext,
  values: SimValues,
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  if (values.shootout === true) {
    try {
      const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
      const endpoints = (values["shootout-endpoint"] ?? []).map(parseEndpoint);
      if (endpoints.length === 0) return fail("--shootout needs at least one --shootout-endpoint name=http://127.0.0.1:PORT/v1[#model].");
      const report = await runShootout({ endpoints, repo: values["shootout-repo"] ? resolve(cwd, values["shootout-repo"]) : undefined, taskIds: values["shootout-task"] });
      if (values["route-learn"]) {
        const storage = process.env.ORVLET_STORAGE_DIR?.trim() || join(homedir(), ".orvlet");
        const data = await loadRouting(storage);
        data.history.push(...shootoutToFinished({ ...report, repo: report.repo === "built-in" ? "built-in" : report.repo }, { engine: "local" }, Date.now()));
        await saveRouting(storage, data);
      }
      const out = resolve(cwd, values.out ?? "shootout.json");
      await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
      ctx.stdout.write(values.json ? `${JSON.stringify({ type: "shootout-finished", report: out, models: report.models.map((m) => ({ endpoint: m.endpoint, passed: m.passed })) })}\n` : `${formatShootoutTable(report)}\nReport: ${out}\n`);
      return 0;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  const multi = values["multi-turn-bench"] === true;
  if (!multi && values["delegation-bench"] !== true) return undefined;
  try {
    const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
    const report = multi ? await runMultiTurnBench() : await runDelegationBench();
    const out = resolve(cwd, values.out ?? (multi ? "multi-turn-bench.json" : "delegation-bench.json"));
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (values.json) {
      ctx.stdout.write(`${JSON.stringify({ type: multi ? "multi-turn-bench-finished" : "delegation-bench-finished", report: out, summary: report.summary })}\n`);
      return 0;
    }
    ctx.stdout.write(`${multi ? "Multi-turn bench" : "Delegation bench"}: ${JSON.stringify(report.summary)}\nReport: ${out}\n`);
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
