import type { ContextSectionSource, ContextUsageSource, TraceSpanLane } from "./shared";

export interface SourceInputs {
  projectId: string;
  logDir: string;
  eventPath: string;
  dbPath: string;
  sessionId: string;
}

export interface ObservationEventState {
  connected: boolean;
  error: string | null;
  lastChangeAt?: string;
  watchedPathCount: number;
}

export type EnvShell = "posix" | "powershell" | "cmd";
export type DebugView = "trace" | "gantt" | "network";

export const envShellLabels: Record<EnvShell, string> = {
  posix: "POSIX",
  powershell: "PowerShell",
  cmd: "CMD",
};

export const viewLabels: Record<DebugView, string> = {
  trace: "Trace",
  gantt: "by Gantt",
  network: "The Network Request",
};

export const laneOrder: TraceSpanLane[] = [
  "turn",
  "model",
  "tool",
  "permission",
  "subagent",
  "network",
  "storage",
  "log",
  "event",
];

export const laneLabels: Record<TraceSpanLane, string> = {
  turn: "Turn",
  model: "model",
  tool: "tool",
  network: "The network",
  permission: "permissions",
  storage: "stored",
  subagent: "The child Agent",
  event: "event",
  log: "The Diary",
};

export const sourceLabels: Record<ContextSectionSource, string> = {
  system_prompt: "The system",
  skills: "Skills",
  tools: "tool",
  other: "other",
};

export const sourceClasses: Record<ContextSectionSource, string> = {
  system_prompt: "tone-system",
  skills: "tone-skills",
  tools: "tone-tools",
  other: "tone-other",
};

export const usageSourceLabels: Record<ContextUsageSource, string> = {
  system_prompt: "system advice",
  meta_user_context: "Meta User The above",
  skills: "Skills",
  tool_prompt: "The tool suggests",
  system_tool_schemas: "System tools",
  mcp_tool_schemas: "MCP tool",
  messages: "message",
  other: "other",
};

export const usageSourceClasses: Record<ContextUsageSource, string> = {
  system_prompt: "tone-system",
  meta_user_context: "tone-meta-user",
  skills: "tone-skills",
  tool_prompt: "tone-tools",
  system_tool_schemas: "tone-tool-schema",
  mcp_tool_schemas: "tone-mcp",
  messages: "tone-messages",
  other: "tone-other",
};
