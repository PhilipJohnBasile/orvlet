// `orvlet eval --tool-profile-bench` (row 1983, specs/harness-tool-profile-row1983.md "Measured
// comparison"): run one fixed coding-task set under each tool profile against a real loopback model,
// then report success, schema cost and model tokens per profile and choose the winner from the
// measurement (higher success first, then fewer total tokens).
import type { MultiTurnTask } from "../eval-multi-turn/types.js";
import {
  createDiskWorkspace, createOpenAiCodingAgent, loopbackBenchEndpoint, realAgentTools, runMultiTurnTask, scriptedUser,
  type RealAgentToolProfile,
} from "../eval-multi-turn/index.js";
import { PROFILE_BENCH_TASKS } from "./tasks.js";

export const TOOL_PROFILE_BENCH_FORMAT = "orvlet.tool-profile-bench";

export interface ProfileBenchCell {
  profile: RealAgentToolProfile;
  schemaBytes: number;
  schemaTokens: number;
  tasks: number;
  passed: number;
  successRate: number;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  requests: number;
  elapsedMs: number;
  perTask: Array<{ id: string; passed: boolean; detail: string }>;
}

export interface ToolProfileBenchReport {
  format: typeof TOOL_PROFILE_BENCH_FORMAT;
  version: 1;
  model: string;
  toolProfiles: ProfileBenchCell[];
  chosen: RealAgentToolProfile;
  reason: string;
}

const displayedTools = (profile: RealAgentToolProfile): string => (profile === "bash-only" ? "Bash" : "Bash, Read, Write, Edit, Glob, Grep");

/** Schema bytes of exactly the tool definitions the runtime sends for this profile. */
export function profileSchemaBytes(profile: RealAgentToolProfile): number {
  return Buffer.byteLength(JSON.stringify(realAgentTools(profile)), "utf8");
}

export function chooseMeasuredProfile(cells: readonly ProfileBenchCell[]): { profile: RealAgentToolProfile; reason: string } {
  const ranked = [...cells].sort((left, right) => {
    if (right.successRate !== left.successRate) return right.successRate - left.successRate;
    const leftTokens = left.schemaTokens + left.promptTokens + left.completionTokens;
    const rightTokens = right.schemaTokens + right.promptTokens + right.completionTokens;
    return leftTokens - rightTokens;
  });
  const first = ranked[0]!;
  return {
    profile: first.profile,
    reason: `${first.profile} won ${first.passed}/${first.tasks} tasks; ties break on fewer schema and model tokens (${first.schemaTokens + first.promptTokens + first.completionTokens}).`,
  };
}

async function runProfile(
  profile: RealAgentToolProfile,
  endpoint: string,
  model: string,
  tasks: readonly MultiTurnTask[],
): Promise<ProfileBenchCell> {
  const started = Date.now();
  const cell: ProfileBenchCell = {
    profile,
    schemaBytes: profileSchemaBytes(profile),
    schemaTokens: Math.ceil(profileSchemaBytes(profile) / 4),
    tasks: tasks.length,
    passed: 0,
    successRate: 0,
    promptTokens: 0,
    completionTokens: 0,
    toolCalls: 0,
    requests: 0,
    elapsedMs: 0,
    perTask: [],
  };
  for (const task of tasks) {
    const workspace = await createDiskWorkspace();
    try {
      const agent = createOpenAiCodingAgent({ endpoint, model, profile });
      const result = await runMultiTurnTask(task, scriptedUser, agent, workspace);
      const turn = result.turns[0]!;
      cell.passed += turn.passed ? 1 : 0;
      cell.promptTokens += agent.usage.promptTokens;
      cell.completionTokens += agent.usage.completionTokens;
      cell.toolCalls += agent.usage.toolCalls;
      cell.requests += agent.usage.requests;
      cell.perTask.push({
        id: task.id,
        passed: turn.passed,
        detail: turn.passed ? "acceptance passed" : `tests=${JSON.stringify(turn.tests.failed)} requested=${JSON.stringify(turn.requested)}`,
      });
    } finally {
      await workspace.dispose();
    }
  }
  cell.successRate = tasks.length === 0 ? 0 : Math.round((cell.passed / tasks.length) * 10000) / 10000;
  cell.elapsedMs = Date.now() - started;
  return cell;
}

export async function runToolProfileBench(input: {
  endpoint: string;
  model?: string;
  tasks?: readonly MultiTurnTask[];
}): Promise<ToolProfileBenchReport> {
  const endpoint = loopbackBenchEndpoint(input.endpoint);
  const model = input.model ?? "local";
  const tasks = input.tasks ?? PROFILE_BENCH_TASKS;
  const cells = [
    await runProfile("bash-only", endpoint, model, tasks),
    await runProfile("coding-agent", endpoint, model, tasks),
  ];
  const chosen = chooseMeasuredProfile(cells);
  return {
    format: TOOL_PROFILE_BENCH_FORMAT,
    version: 1,
    model,
    toolProfiles: cells,
    chosen: chosen.profile,
    reason: chosen.reason,
  };
}

export { displayedTools };
