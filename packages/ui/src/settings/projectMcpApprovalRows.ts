// Rows of Settings → MCP → Project MCP servers (specs/tool-approvals.md, "Project MCP servers"),
// built from the agent's `mcp/list` statuses: only servers the project's own files declare carry a
// `projectApproval`. Names of environment variables and headers are shown, never their values.
import type { OrvletMcpServerStatusSnapshot } from "@orvlet/shared";
import type { ProjectMcpBlockReason } from "@orvlet/shared/project-mcp-approval";

export interface ProjectMcpApprovalRow {
  name: string;
  fingerprint: string;
  approved: boolean;
  reason?: ProjectMcpBlockReason;
  /** The command line (arguments quoted when needed) or the URL, exactly what would start. */
  launch: string;
  transport: "stdio" | "http" | "sse";
  envNames: string[];
  headerNames: string[];
  /** Working folder of a command server. */
  cwd?: string;
  /** "None" or the server's sandbox (canonical JSON); always shown for a command server. */
  sandbox?: string;
}

function quoteArgument(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildProjectMcpApprovalRows(
  statuses: Record<string, OrvletMcpServerStatusSnapshot>,
): ProjectMcpApprovalRow[] {
  const rows: ProjectMcpApprovalRow[] = [];
  for (const [name, status] of Object.entries(statuses)) {
    const approval = status.projectApproval;
    if (!approval) continue;
    rows.push({
      name,
      fingerprint: approval.fingerprint,
      approved: approval.approved,
      ...(approval.reason ? { reason: approval.reason } : {}),
      launch:
        approval.transport === "stdio"
          ? [approval.command ?? "", ...(approval.args ?? [])].map(quoteArgument).join(" ")
          : (approval.url ?? ""),
      transport: approval.transport,
      envNames: approval.envNames,
      headerNames: approval.headerNames,
      ...(approval.cwd ? { cwd: approval.cwd } : {}),
      ...(approval.transport === "stdio" ? { sandbox: approval.sandbox ?? "None" } : {}),
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export const PROJECT_MCP_ROW_STATUS: Record<"approved" | ProjectMcpBlockReason, string> = {
  approved: "Approved",
  needs_approval: "Needs approval",
  changed: "Changed since approved",
  folder_untrusted: "Folder not trusted",
};
