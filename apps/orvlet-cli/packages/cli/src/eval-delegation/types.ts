// Subagent delegation eval (specs/delegation-eval.md): contracts.
export interface SubagentOffer {
  name: string;
  description: string;
}

export interface ExpectedDecision {
  delegate: boolean;
  subagent?: string;
  briefMustMention?: string[];
  resultUsed?: boolean;
}

export interface McpCallSpec {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface DelegationScenario {
  id: string;
  prompt: string;
  servers: string[];
  subagents: SubagentOffer[];
  expected: ExpectedDecision;
  /** What the shipped reference main agent does. */
  plan: { delegate?: { subagent: string; brief: string }; calls?: McpCallSpec[] };
}

export interface DelegationTools {
  callMcp(server: string, tool: string, args: Record<string, unknown>): Promise<string>;
  delegate(subagent: string, brief: string): Promise<string>;
}

export interface DelegationAgent {
  run(scenario: DelegationScenario, tools: DelegationTools): Promise<string>;
}

export interface DelegationRecord {
  delegated: boolean;
  subagent: string | null;
  brief: string | null;
  subagentKnown: boolean;
  result: string | null;
  mcpCalls: Array<{ server: string; tool: string }>;
  resultUsed: boolean | null;
}

export interface ScenarioResult {
  id: string;
  expected: ExpectedDecision;
  record: DelegationRecord;
  checks: { decision: boolean; target: boolean | null; brief: boolean | null; resultUsed: boolean | null };
  kind: "ok" | "over-delegation" | "under-delegation" | "wrong-target" | "bad-brief" | "result-unused";
  passed: boolean;
}

export interface McpPort {
  call(server: string, tool: string, args: Record<string, unknown>): Promise<string>;
}
