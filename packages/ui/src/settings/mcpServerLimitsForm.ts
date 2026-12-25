import { z } from "zod";
import { mcpStartupAndOutputFieldsShape, readMcpStartupAndOutputFields } from "@orvlet/shared/mcp-server-limits";

export interface McpLimitsForm {
  /** Tool allow and deny lists, one name per line, and startup and tool-call timeouts (specs/mcp-tool-filters-and-timeouts.md). */
  enabledTools?: string;
  disabledTools?: string;
  startupTimeoutMs?: string;
  toolTimeoutMs?: string;
  optional?: boolean;
  startupGraceMs?: string;
  maxOutputTokens?: string;
  toolMaxOutputTokens?: string;
  /** Run tools the server declares read-only without asking (specs/approval-controls.md). */
  autoApproveReadOnly?: boolean;
  /** Channels (specs/mcp-channels.md). Senders are one per line or comma separated. */
  channelEnabled?: boolean;
  channelAllowedSenders?: string;
  channelRelayApprovals?: boolean;
}

export function parseToolNames(text: string | undefined): string[] {
  return (text ?? "").split(/[\n,]/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export function parseChannelSenders(text: string | undefined): string[] {
  return (text ?? "").split(/[\n,]/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}
const schema = z.object(mcpStartupAndOutputFieldsShape);
export function validateLimits(value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("Startup and tool timeouts must be integers from 100 to 3600000 ms; tool lists hold at most 500 names. Startup grace must be an integer from 0 to 60000 ms; output limits must be integers from 100 to 1000000 tokens, with at most 200 named tools.");
  return parsed.data;
}
export function limitsToForm(value: Record<string, unknown>): McpLimitsForm {
  const fields = readMcpStartupAndOutputFields(value);
  return {
    enabledTools: (fields.enabledTools ?? []).join("\n"),
    disabledTools: (fields.disabledTools ?? []).join("\n"),
    startupTimeoutMs: fields.startupTimeoutMs?.toString() ?? "",
    toolTimeoutMs: fields.toolTimeoutMs?.toString() ?? "",
    optional: fields.optional,
    startupGraceMs: fields.startupGraceMs?.toString() ?? "",
    maxOutputTokens: fields.maxOutputTokens?.toString() ?? "",
    toolMaxOutputTokens: fields.toolMaxOutputTokens ? JSON.stringify(fields.toolMaxOutputTokens, null, 2) : "",
    autoApproveReadOnly: fields.autoApproveReadOnly === true,
    channelEnabled: fields.channelEnabled === true,
    channelAllowedSenders: (fields.channelAllowedSenders ?? []).join("\n"),
    channelRelayApprovals: fields.channelRelayApprovals === true,
  };
}
export function formToLimits(form: McpLimitsForm) {
  let perTool: unknown;
  if (form.toolMaxOutputTokens?.trim()) {
    try { perTool = JSON.parse(form.toolMaxOutputTokens); }
    catch { throw new Error("Per-tool output limits must be a JSON object of tool names and token limits."); }
  }
  const enabledTools = parseToolNames(form.enabledTools);
  const disabledTools = parseToolNames(form.disabledTools);
  return validateLimits({
    // A listed allow list exposes only its names; an empty field means no allow list.
    enabledTools: enabledTools.length > 0 ? enabledTools : undefined,
    disabledTools: disabledTools.length > 0 ? disabledTools : undefined,
    startupTimeoutMs: form.startupTimeoutMs?.trim() ? Number(form.startupTimeoutMs) : undefined,
    toolTimeoutMs: form.toolTimeoutMs?.trim() ? Number(form.toolTimeoutMs) : undefined,
    optional: form.optional,
    startupGraceMs: form.startupGraceMs?.trim() ? Number(form.startupGraceMs) : undefined,
    maxOutputTokens: form.maxOutputTokens?.trim() ? Number(form.maxOutputTokens) : undefined,
    toolMaxOutputTokens: perTool,
    autoApproveReadOnly: form.autoApproveReadOnly === true ? true : undefined,
    channelEnabled: form.channelEnabled === true ? true : undefined,
    channelAllowedSenders: parseChannelSenders(form.channelAllowedSenders).length > 0 ? parseChannelSenders(form.channelAllowedSenders) : undefined,
    channelRelayApprovals: form.channelRelayApprovals === true ? true : undefined,
  });
}
export function limitsFormError(form: McpLimitsForm): string | undefined {
  try { formToLimits(form); return undefined; }
  catch (error) { return error instanceof Error ? error.message : "Invalid MCP startup or output limits."; }
}
