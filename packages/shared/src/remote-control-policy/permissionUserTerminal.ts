import type { PermissionPresentation } from "./permissionPresentationTypes.js";

/**
 * "Allow Orvlet to read your terminal?" for UserTerminalRead (specs/interactive-terminals.md,
 * "Reading the user's terminal"), or undefined for any other tool.
 */
export function describeUserTerminalReadRequest(toolName: string, input: unknown): PermissionPresentation | undefined {
  if (toolName !== "UserTerminalRead") return undefined;
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : null;
  const terminalId = typeof record?.terminal_id === "string" ? record.terminal_id.trim() : "";
  return {
    category: "fileRead",
    action: { id: "permission.action.userTerminalRead" },
    title: { id: "permission.title.userTerminalRead" },
    risk: { id: "permission.risk.userTerminalRead" },
    targets: terminalId
      ? [{ kind: "text", label: { id: "permission.target.terminal" }, value: terminalId.slice(0, 64) }]
      : [],
  };
}
