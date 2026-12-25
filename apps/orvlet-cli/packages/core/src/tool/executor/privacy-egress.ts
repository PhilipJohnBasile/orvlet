// Privacy filter tool egress (specs/privacy-filter.md, "Tool egress"). The model adapter restores
// placeholders in a filtered model's tool calls so local tools get the real values. A tool that
// sends its input off this Mac (the web, a remote MCP server, a command with network) must not
// carry those values out: before hooks, approval and the handler see the input, every restored
// value is replaced by its placeholder again. The approval and the call therefore see the same
// bytes. Values and the mapping never leave the agent process; only placeholders are logged.
import { privacyFilterEgressGuards } from "@orvlet/shared/privacy-filter";
import type { TurnSandboxGrants } from "@orvlet/shared/command-sandbox-escalation";
import type { ExecutableToolCall, ToolEntry } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export async function protectPrivacyFilterEgress(
  deps: Pick<ToolExecutorDeps, "sessionId" | "executionPort" | "getWorkspaceRoot" | "workspaceIdentity" | "logger">,
  toolCall: Pick<ExecutableToolCall, "id" | "name">,
  entry: ToolEntry,
  input: unknown,
  /** Sandbox access granted for this turn (specs/request-permissions-tool.md); it can add network. */
  turnSandboxGrants?: TurnSandboxGrants,
): Promise<unknown> {
  const guards = privacyFilterEgressGuards();
  if (guards.length === 0 || !entry.resolvePrivacyEgress) return input;
  const sessionId = String(deps.sessionId);
  // Cheap first: nothing to protect when no guard has a restored value in this input.
  const candidates = guards
    .map((guard) => ({ guard, result: guard.protect(sessionId, input) }))
    .filter((candidate) => candidate.result !== undefined);
  if (candidates.length === 0) return input;
  let destination: string | undefined;
  try {
    destination = await entry.resolvePrivacyEgress(input, {
      executionPort: deps.executionPort,
      workspaceRoot: deps.getWorkspaceRoot(),
      ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
      ...(turnSandboxGrants ? { turnSandboxGrants } : {}),
    });
  } catch {
    // Unknown destination: treat it as leaving the Mac (fail closed).
    destination = "an unknown destination";
  }
  if (!destination) return input;
  let current = input;
  const placeholders = new Set<string>();
  for (const { guard } of candidates) {
    const result = guard.protect(sessionId, current);
    if (!result) continue;
    current = result.input;
    for (const placeholder of result.placeholders) placeholders.add(placeholder);
  }
  deps.logger?.info("Privacy filter kept placeholders in a tool call that sends data off this Mac", {
    event: "tool.privacy_filter.egress",
    module: "core.tool.executor",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    destination,
    placeholders: [...placeholders].slice(0, 50),
  });
  return current;
}
