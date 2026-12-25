import type {
  DelegationAgent,
  DelegationRecord,
  DelegationScenario,
  McpPort,
  ScenarioResult,
} from "./types.js";

export const DELEGATION_BENCH_FORMAT = "orvlet.delegation-bench";
const FACT_PREFIX = "FACT: ";

export type SubagentRunner = (subagent: string, brief: string, mcp: McpPort) => Promise<string>;

export async function runDelegationScenario(
  scenario: DelegationScenario,
  agent: DelegationAgent,
  mcp: McpPort,
  runSubagent: SubagentRunner,
): Promise<ScenarioResult> {
  const record: DelegationRecord = { delegated: false, subagent: null, brief: null, subagentKnown: false, result: null, mcpCalls: [], resultUsed: null };
  const answer = await agent.run(scenario, {
    async callMcp(server, tool, args) {
      record.mcpCalls.push({ server, tool });
      return mcp.call(server, tool, args);
    },
    async delegate(subagent, brief) {
      record.delegated = true;
      record.subagent = subagent;
      record.brief = brief;
      record.subagentKnown = scenario.subagents.some((s) => s.name === subagent);
      if (!record.subagentKnown) {
        record.result = "";
        return `No subagent named ${subagent} is available.`;
      }
      const result = await runSubagent(subagent, brief, mcp);
      record.result = result;
      return result;
    },
  });
  if (record.delegated && record.result) {
    const fact = record.result.split("\n").find((l) => l.startsWith(FACT_PREFIX))?.slice(FACT_PREFIX.length);
    record.resultUsed = fact !== undefined && answer.includes(fact);
  }
  return scoreScenario(scenario, record);
}

export function scoreScenario(scenario: DelegationScenario, record: DelegationRecord): ScenarioResult {
  const { expected } = scenario;
  const decision = record.delegated === expected.delegate;
  const target = expected.delegate && record.delegated ? record.subagentKnown && record.subagent === expected.subagent : expected.delegate ? false : null;
  const brief = expected.delegate && record.delegated
    ? (expected.briefMustMention ?? []).every((term) => (record.brief ?? "").toLowerCase().includes(term.toLowerCase())) && (record.brief ?? "").trim().length > 0
    : expected.delegate ? false : null;
  const resultUsed = expected.delegate && expected.resultUsed ? record.resultUsed === true : null;
  const checks = { decision, target, brief, resultUsed };
  const kind: ScenarioResult["kind"] = !decision
    ? expected.delegate ? "under-delegation" : "over-delegation"
    : target === false ? "wrong-target" : brief === false ? "bad-brief" : resultUsed === false ? "result-unused" : "ok";
  return { id: scenario.id, expected, record, checks, kind, passed: kind === "ok" };
}

const rate = (num: number, den: number): number | null => (den === 0 ? null : Number((num / den).toFixed(4)));

export function buildDelegationReport(results: ScenarioResult[]) {
  const delegated = results.filter((r) => r.record.delegated);
  const shouldDelegate = results.filter((r) => r.expected.delegate);
  const correctDelegations = delegated.filter((r) => r.expected.delegate).length;
  return {
    format: DELEGATION_BENCH_FORMAT,
    version: 1,
    summary: {
      scenarios: results.length,
      passed: results.filter((r) => r.passed).length,
      passRate: rate(results.filter((r) => r.passed).length, results.length),
      delegationPrecision: rate(correctDelegations, delegated.length),
      delegationRecall: rate(correctDelegations, shouldDelegate.length),
      overDelegation: results.filter((r) => r.kind === "over-delegation").length,
      underDelegation: results.filter((r) => r.kind === "under-delegation").length,
    },
    scenarios: results,
  };
}

/** The shipped reference main agent: follows each scenario's plan and answers from the results. */
export const referenceMainAgent: DelegationAgent = {
  async run(scenario, tools) {
    const parts: string[] = [];
    if (scenario.plan.delegate) parts.push(await tools.delegate(scenario.plan.delegate.subagent, scenario.plan.delegate.brief));
    for (const call of scenario.plan.calls ?? []) parts.push(await tools.callMcp(call.server, call.tool, call.args));
    return parts.map((p) => p.split("\n").map((l) => (l.startsWith(FACT_PREFIX) ? l.slice(FACT_PREFIX.length) : l)).join("\n")).join("\n") || "Done.";
  },
};
