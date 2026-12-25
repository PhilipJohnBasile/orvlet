// ============================================================
// security_export — track findings as issues or one private draft advisory with an approved payload
// (specs/security-workflows.md). preview shows the exact payload and writes nothing; create always
// asks the user and re-checks the payload hash.
// ============================================================

import {
  SECURITY_EXPORTS_RECORD_PATH,
  SECURITY_EXPORT_TOOL_NAME,
  SecurityExportInputJsonSchema,
  SecurityExportInputSchema,
  SecurityExportOutputJsonSchema,
  SecurityExportOutputSchema,
  SecurityExportRecordSchema,
  type SecurityExportOutput,
  type SecurityExportRecord,
} from "@orvlet/contracts";
import { ledgerNotes, readLedger } from "../security-validation/files.js";
import { failure, readWorkspaceText, writeWorkspaceText } from "../security-workflow/common.js";
import { createPayload, type CreatedItem } from "../security-workflow/export-create.js";
import { buildExport } from "../security-workflow/export-payload.js";
import type { ToolEntry, ToolHandler, ToolRuntimePermissionCapability } from "../types.js";

const DESCRIPTION = [
  "Tracks up to 25 security findings from the ledger as GitHub, Linear or Jira issues, or as one private draft GitHub",
  "advisory. It checks for duplicates (earlier exports and existing_titles you read from the destination). action preview",
  "shows the exact title, body and destination and a payload hash and writes nothing. action create always asks the user",
  "with the same payload, needs the exact items from the preview as approved, and creates the issues with the user's gh sign-in; for Linear and Jira",
  "it writes the approved payload to .orvlet/security-exports for you to submit with the user's own connected tool.",
].join(" ");

async function readRecord(context: Parameters<ToolHandler>[1]): Promise<SecurityExportRecord> {
  const read = await readWorkspaceText(context, SECURITY_EXPORTS_RECORD_PATH, 1024 * 1024);
  if (read.status !== "ok") return { version: 1, exports: [] };
  try {
    const parsed = SecurityExportRecordSchema.safeParse(JSON.parse(read.text));
    return parsed.success ? parsed.data : { version: 1, exports: [] };
  } catch {
    return { version: 1, exports: [] };
  }
}

const securityExportHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityExportInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_export needs file access in this session.");
  const ledger = await readLedger(context, parsed.ledger, "read");
  if (!ledger.ok) return failure(ledger.error);
  const ids = [...new Set(parsed.finding_ids)];
  const findings = ids.map((id) => ledger.ledger.findings.find((finding) => finding.id === id));
  const missing = ids.filter((_id, index) => !findings[index]);
  if (missing.length > 0) return failure(`No finding ${missing.join(", ")} in ${ledger.path.shown}.`);
  const record = await readRecord(context);
  const built = buildExport(findings.filter((finding) => finding !== undefined), parsed, record);
  if ("error" in built) return failure(built.error);
  const notes = ledgerNotes(ledger);
  const base = { destination: parsed.destination, target: parsed.target, payloads: built.payloads, payloadSha256: built.payloadSha256, duplicates: built.duplicates };
  if (parsed.action === "preview") {
    const output: SecurityExportOutput = { action: "preview", ...base, created: [], notes: [...notes, "Preview only: nothing was created or written."] };
    return output;
  }
  if (built.payloads.length === 0) return failure("Every selected finding is a duplicate; nothing to create. Set include_duplicates to export them anyway.");
  const same =
    parsed.approved !== undefined &&
    parsed.approved.length === built.payloads.length &&
    parsed.approved.every((item, index) => item.title === built.payloads[index]!.title && item.body === built.payloads[index]!.body);
  if (!same) {
    return failure("The approved title and body differ from what the findings produce now (or approved was not given). Run action preview again and pass its exact items as approved; nothing was created.");
  }
  const created: CreatedItem[] = [];
  for (const [index, payload] of built.payloads.entries()) {
    if (context.abortSignal.aborted) break;
    const made = await createPayload(context, payload, index);
    if ("error" in made) {
      notes.push(`Stopped after ${created.length} of ${built.payloads.length}: ${made.error}`);
      break;
    }
    created.push(made);
    for (const findingId of payload.findingIds) {
      record.exports.push({ findingId, destination: parsed.destination, target: parsed.target, payloadSha256: built.payloadSha256, ...(made.link ? { link: made.link } : {}), ...(made.handoffFile ? { handoffFile: made.handoffFile } : {}), at: new Date().toISOString() });
    }
  }
  if (created.length > 0) {
    const written = await writeWorkspaceText(context, SECURITY_EXPORTS_RECORD_PATH, `${JSON.stringify({ version: 1, exports: record.exports.slice(-5000) }, null, 2)}\n`);
    if ("error" in written) notes.push(`The export record could not be saved: ${written.error}`);
  }
  if (created.length === 0) return failure(notes.at(-1) ?? "Nothing was created.");
  const output: SecurityExportOutput = { action: "create", ...base, created, notes };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityExportOutputSchema.safeParse(output);
  if (!parsed.success) return "No export was produced.";
  const data = parsed.data;
  const lines: string[] = [];
  if (data.action === "preview") {
    lines.push(`Preview for ${data.destination} ${data.target}: ${data.payloads.length} item(s), payload hash ${data.payloadSha256.slice(0, 16)}. Nothing was created.`);
    for (const payload of data.payloads) lines.push("", `Destination: ${payload.destination} ${payload.target}`, `Title: ${payload.title}`, "Body:", payload.body);
    if (data.duplicates.length > 0) lines.push("", "Left out as duplicates:", ...data.duplicates.map((item) => `- ${item.findingId}: ${item.reason}`));
    lines.push("", "Show the user this exact payload, then call create with the same input and each item's exact title and body as approved; the user must approve it.");
  } else {
    lines.push(`The user approved the payload. Created ${data.created.length} item(s) for ${data.destination} ${data.target}:`);
    for (const item of data.created) {
      lines.push(`- ${item.title}${item.link ? ` ${item.link}` : ""}${item.handoffFile ? ` (approved payload saved in ${item.handoffFile}; submit it with the user's own ${data.destination} tool)` : ""}`);
    }
  }
  lines.push(...data.notes);
  return lines.join("\n");
}

/** A preview is read-only; create always asks the user, with no "always allow". */
function exportPermission(input: unknown): ToolRuntimePermissionCapability {
  if ((input as { action?: unknown } | null)?.action === "preview") {
    return {
      readOnly: true,
      needsApproval: false,
      sideEffectScope: "none",
      riskLevel: "low",
      allowedInPlanMode: true,
      permission: { permission: "read", needsApproval: false, sideEffectScope: "none", riskLevel: "low" },
    };
  }
  // The user approves each exact payload; it cannot be pre-approved, remembered or given by Full access.
  return { permission: { alwaysAsk: true, askOptions: { allowAlways: false } } };
}

export const securityExportToolEntry: ToolEntry = {
  capability: "Track security findings as issues or a private draft advisory with an approved payload",
  metadata: {
    name: SECURITY_EXPORT_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 180_000,
    maxOutputBytes: 100_000,
    sideEffectScope: "network",
    riskLevel: "high",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityExportHandler,
  formatModelContent,
  inputSchema: SecurityExportInputJsonSchema,
  outputSchema: SecurityExportOutputJsonSchema,
  runtimeInputSchema: SecurityExportInputSchema,
  runtimeOutputSchema: SecurityExportOutputSchema,
  resolvePermissionCapability: exportPermission,
  permission: {
    permission: "edit",
    reason: "security_export creates issues or an advisory in a place the user chose; only the user can approve the exact payload",
    riskLevel: "high",
    sideEffectScope: "network",
    needsApproval: true,
    patternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 100_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 180_000, maxMs: 180_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_export was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
