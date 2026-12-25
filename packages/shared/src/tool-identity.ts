export const ORVLET_KNOWN_TOOL_NAMES = [
  "Read",
  "Write",
  "Edit",
  "ApplyPatch",
  "HashlineEdit",
  "Bash",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "web_search",
  "TodoRead",
  "TodoWrite",
  "GoalRead",
  "ReadSessionContext",
  "SearchSessions",
  "AskUserQuestion",
  "SendMessage",
  "RespondToCoordinator",
  "TaskOutput",
  "TaskStop",
  "js",
  "js_reset",
  "js_add_node_module_dir",
  "mcp__node_repl__js",
  "mcp__node_repl__js_reset",
  "mcp__node_repl__js_add_node_module_dir",
  "Agent",
  "Task",
  "Skill",
  "CreateWorkflow",
  // Modified entry: confirm the window for the registration workflow family.
  // The confirmation block is selected to run by family; the tool line is split by name first (resolveRenderer.ts), so the family fallback won't sweat it.
  "AmendWorkflow",
  // The wire name is snake_case for submit_result (the only one in the repository); the bottom line must be literally present:
  // When the UI identity is not registered, it returns unknown; a Dynamic Workflow actor submission will fall back to the raw fallback renderer.
  "submit_result",
] as const;

export type OrvletKnownToolName = (typeof ORVLET_KNOWN_TOOL_NAMES)[number];

export type OrvletToolFamily =
  | "file-read"
  | "file-write"
  | "shell"
  | "search"
  | "todo"
  | "ask-user-question"
  | "agent"
  | "skill"
  | "goal"
  | "session-context"
  | "message"
  | "task-control"
  | "node-repl"
  | "workflow";

const TOOL_FAMILY_BY_NAME: Record<OrvletKnownToolName, OrvletToolFamily> = {
  Read: "file-read",
  Write: "file-write",
  Edit: "file-write",
  ApplyPatch: "file-write",
  HashlineEdit: "file-write",
  Bash: "shell",
  Glob: "search",
  Grep: "search",
  WebFetch: "search",
  WebSearch: "search",
  web_search: "search",
  TodoRead: "todo",
  TodoWrite: "todo",
  GoalRead: "goal",
  ReadSessionContext: "session-context",
  SearchSessions: "session-context",
  AskUserQuestion: "ask-user-question",
  SendMessage: "message",
  RespondToCoordinator: "message",
  TaskOutput: "task-control",
  // If TaskStop's UI identity is not registered, it will return unknown, finally falling back to the raw fallback renderer.
  TaskStop: "task-control",
  js: "node-repl",
  js_reset: "node-repl",
  js_add_node_module_dir: "node-repl",
  // node_repl is exposed via MCP, and its entry UI name is the MCP pre-sign.
  // If the old built-in name and special REPL renderer are registered, it will return the unknown fallback.
  mcp__node_repl__js: "node-repl",
  mcp__node_repl__js_reset: "node-repl",
  mcp__node_repl__js_add_node_module_dir: "node-repl",
  Agent: "agent",
  Task: "agent",
  Skill: "skill",
  CreateWorkflow: "workflow",
  AmendWorkflow: "workflow",
  submit_result: "workflow",
};

const TOOL_NAME_BY_LOWER = new Map<string, OrvletKnownToolName>(
  ORVLET_KNOWN_TOOL_NAMES.map((toolName) => [toolName.toLowerCase(), toolName]),
);

export function normalizeOrvletToolName(
  value: string | null | undefined,
): OrvletKnownToolName | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }

  return TOOL_NAME_BY_LOWER.get(normalized.toLowerCase()) ?? null;
}

export function getOrvletToolFamilyForName(
  value: string | null | undefined,
): OrvletToolFamily | null {
  const toolName = normalizeOrvletToolName(value);
  return toolName ? TOOL_FAMILY_BY_NAME[toolName] : null;
}

export function isOrvletToolFamily(
  value: string | null | undefined,
  family: OrvletToolFamily,
): boolean {
  return getOrvletToolFamilyForName(value) === family;
}

export function isOrvletFileContentWriteToolName(value: string | null | undefined): boolean {
  return normalizeOrvletToolName(value) === "Write";
}
