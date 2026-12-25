import { mcpModeAdmitsClass, type McpAccessMode, type McpToolClass } from "@orvlet/shared/mcp-access";

const methods = {
  "workspaces.list": "read",
  "tasks.list": "read",
  "tasks.read": "read",
  "models.list": "read",
  "tasks.start": "write",
  "tasks.send": "write",
  "tasks.interrupt": "operate",
  "tasks.update": "operate",
  "automations.list": "operate",
  "automations.manage": "operate",
} as const satisfies Record<string, McpToolClass>;

export type RemoteBridgeMethod = keyof typeof methods;

export function admitsRemoteBridgeMethod(method: string, mode: McpAccessMode | null, preApproved = false): boolean {
  if (!mode || !Object.hasOwn(methods, method) || (preApproved && mode !== "full")) return false;
  return mcpModeAdmitsClass(mode, methods[method as RemoteBridgeMethod]);
}
