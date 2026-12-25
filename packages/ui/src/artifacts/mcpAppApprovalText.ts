/**
 * Header line of an MCP App pane about its tool calls (specs/mcp-apps.md). The app's tool calls go
 * through the same permission mode and rules as model calls, so the text follows the task's mode:
 * Full access runs them without asking, and a saved "always allow" rule also skips the prompt.
 */
export function describeMcpAppToolCallApproval(modeId: string | null | undefined): string {
  if (modeId === "yolo") {
    return "Runs in an isolated sandbox without network access. This task uses Full access, so the app's tool calls run without asking.";
  }
  if (!modeId) {
    return "Runs in an isolated sandbox without network access. Its tool calls follow this task's permission mode and rules; under Full access or an always-allow rule they run without asking.";
  }
  return "Runs in an isolated sandbox without network access. Its tool calls ask for approval unless an always-allow rule covers them.";
}
