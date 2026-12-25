// Inherited MCP servers shown read-only on the MCP settings page (specs/config-inheritance.md,
// "Interface"). Approval and switches stay on the Instructions & rules page.
import type {
  ConfigInheritanceSnapshot,
  InheritedMcpDetails,
  InheritedItemStatus,
  InheritedScope,
  InheritedTool,
} from "@orvlet/shared/config-inheritance";

export type InheritedMcpApproval = "approved" | "changed" | "notApproved";

export interface InheritedMcpServerRow {
  id: string;
  name: string;
  tool: InheritedTool;
  scope: InheritedScope;
  displayPath: string;
  status: InheritedItemStatus;
  statusReason?: string;
  /** Approval of the current source file: approved, approved for an older version, or never. */
  approval: InheritedMcpApproval;
  /** `stdio`, `http` or `sse`, with the command or URL; never environment or header values. */
  transport?: string;
  target?: string;
}

/** The inherited MCP servers of a snapshot, filtered by a name/path search, in snapshot order. */
export function buildInheritedMcpServerRows(
  snapshot: ConfigInheritanceSnapshot,
  query = "",
): InheritedMcpServerRow[] {
  const needle = query.trim().toLowerCase();
  const rows: InheritedMcpServerRow[] = [];
  for (const item of snapshot.items) {
    if (item.kind !== "mcpServer" || item.tool === "orvlet") continue;
    if (needle && !item.name.toLowerCase().includes(needle) && !item.displayPath.toLowerCase().includes(needle)) {
      continue;
    }
    const mcp = item.mcp;
    const approval: InheritedMcpApproval = !mcp?.approvedHash
      ? "notApproved"
      : mcp.approvedHash === mcp.sourceHash
        ? "approved"
        : "changed";
    rows.push({
      id: item.id,
      name: item.name,
      tool: item.tool,
      scope: item.scope,
      displayPath: item.displayPath,
      status: item.status,
      ...(item.statusReason ? { statusReason: item.statusReason } : {}),
      approval,
      ...(mcp ? { transport: mcp.transport } : {}),
      ...(mcp && (mcp.transport === "stdio" ? mcp.command : mcp.url)
        ? { target: mcp.transport === "stdio" ? mcp.command : mcp.url }
        : {}),
    });
  }
  return rows;
}

/**
 * One line per environment variable or header whose value references `${VAR}`: the key and the
 * NAMES of this computer's environment variables expanded into it at hand-off. Never values.
 */
export function formatInheritedMcpValueReferences(
  references: InheritedMcpDetails["valueReferences"] | undefined,
): string[] {
  return (references ?? []).map(
    (reference) => `${reference.key} ← ${reference.variables.map((name) => `$${name}`).join(", ")}`,
  );
}
