import type { PermissionMessage, PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";

/**
 * Prompts of the security workflow tools that ask (specs/security-workflows.md): `security_export`
 * create shows the exact destination, titles and (on demand) full bodies; `security_hardening`
 * shows which option the user is asked to pick.
 */

const WORKFLOW_TOOLS = new Set(["security_export", "security_hardening"]);

export function isSecurityWorkflowPermissionTool(toolName: string | null | undefined): boolean {
  return typeof toolName === "string" && WORKFLOW_TOOLS.has(toolName);
}

const message = (id: string, values?: Record<string, string | number>): PermissionMessage => (values ? { id, values } : { id });
const target = (labelId: string, value: string): PermissionTarget => ({ kind: "text", label: message(labelId), value: value.length > 300 ? `${value.slice(0, 299)}…` : value });

function text(input: Record<string, unknown> | null, key: string): string | undefined {
  const value = input?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function describeSecurityWorkflowRequest(toolName: string, input: Record<string, unknown> | null): PermissionPresentation {
  if (toolName === "security_export") {
    const approved = Array.isArray(input?.approved) ? (input.approved as { title?: unknown; body?: unknown }[]) : [];
    const destination = `${text(input, "destination") ?? "destination"} ${text(input, "target") ?? ""}`.trim();
    const full = approved
      .map((item, index) => `[${index + 1}/${approved.length}] ${destination}\nTitle: ${String(item.title ?? "")}\n\n${String(item.body ?? "")}`)
      .join("\n\n----------------\n\n");
    return {
      category: "other",
      action: message("permission.action.securityExport", { destination }),
      title: message("permission.title.securityExport"),
      risk: message("permission.risk.securityExport"),
      targets: [
        target("permission.target.exportDestination", destination),
        ...approved.slice(0, 2).map((item) => target("permission.target.exportTitle", String(item.title ?? ""))),
      ],
      ...(full ? { code: full, codeToggle: { show: "permission.securityExport.showPayload", hide: "permission.securityExport.hidePayload" } } : {}),
      highRisk: true,
    };
  }
  const group = text(input, "group");
  const option = text(input, "option");
  return {
    category: "other",
    action: message("permission.action.securityHardening"),
    title: message("permission.title.securityHardening"),
    risk: message("permission.risk.securityHardening"),
    targets: [
      ...(group ? [target("permission.target.hardeningGroup", group)] : []),
      ...(option ? [target("permission.target.hardeningOption", option)] : []),
    ],
  };
}
