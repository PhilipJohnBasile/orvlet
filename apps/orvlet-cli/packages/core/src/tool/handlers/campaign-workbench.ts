// ============================================================
// campaign_report / campaign_change_file (specs/campaign-workbench.md, parity row 1521).
// Measurement of campaign exports the user supplies, with every figure traceable to its rows,
// creative variant checks, and an explicitly reviewed change file the user imports into the ad
// platform's own editor. No advertiser account, no advertising API, nothing uploaded.
// ============================================================

import {
  CAMPAIGN_CHANGE_FILE_TOOL_NAME,
  CAMPAIGN_EXPORT_MAX_BYTES,
  CAMPAIGN_REPORT_TOOL_NAME,
  CampaignChangeFileInputJsonSchema,
  CampaignChangeFileInputSchema,
  CampaignChangeFileOutputJsonSchema,
  CampaignChangeFileOutputSchema,
  CampaignReportInputJsonSchema,
  CampaignReportInputSchema,
  CampaignReportOutputJsonSchema,
  CampaignReportOutputSchema,
  type CampaignReportOutput,
} from "@orvlet/contracts";
import { CampaignImportError, importCampaignExport, type CampaignImport } from "../campaign/export-import.js";
import { buildChangeFile } from "../campaign/change-file.js";
import { formatCampaignChangeFile, formatCampaignReport } from "../campaign/format.js";
import { ATTRIBUTION_LIMITS, computeCampaignReport, filterCampaignRecords } from "../campaign/report.js";
import { checkVariant } from "../campaign/variants.js";
import { readUserDataFile, UserDataFileError, type UserDataFile } from "../tabular/user-file.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../types.js";

const EXPORT_EXTENSIONS = [".csv", ".tsv", ".txt"] as const;

const REPORT_DESCRIPTION = [
  "Measures ad campaign performance from report exports the user supplied (CSV or TSV files exported from Google Ads,",
  "Meta Ads Manager, Microsoft Advertising or similar). Returns impressions, clicks, cost, conversions, conversion value,",
  "CTR, CPC, conversion rate, CPA and ROAS per campaign, ad group, ad, date or channel, each with the export file and",
  "line numbers it was summed from, plus skipped rows and attribution limits. Missing cells are never counted as 0 and",
  "money is never added across currencies. Optionally checks creative variants (headlines, descriptions) against the",
  "platform's text limits. Read-only: it uses no ad account and uploads nothing. Cite figures with their row references.",
].join(" ");

const CHANGE_DESCRIPTION = [
  "Writes an explicitly reviewed campaign change file (CSV in Google Ads Editor's import columns) for the user to import",
  "into the ad platform's own editor: budget changes, pausing or enabling campaigns and ad groups, and new responsive",
  "search ads. Every campaign and ad group must exist in the given exports; budgets must use the export's currency;",
  "ads must pass the text limits. Asks the user every time and never overwrites a file. It uploads nothing and changes",
  "no ad account: the user imports and posts the changes themselves.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

function issues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues.map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`).join("; ");
}

async function loadExports(
  paths: readonly string[],
  context: ToolExecutionContext,
  options: { date_format?: "iso" | "mdy" | "dmy"; currency?: string },
  toolName: string,
): Promise<{ files: UserDataFile[]; imports: CampaignImport[] } | ToolHandlerFailure> {
  const files: UserDataFile[] = [];
  const imports: CampaignImport[] = [];
  for (const path of paths) {
    try {
      const file = await readUserDataFile(path, context, { maxBytes: CAMPAIGN_EXPORT_MAX_BYTES, extensions: EXPORT_EXTENSIONS, toolName });
      files.push(file);
      imports.push(
        importCampaignExport(file.shown, file.text, {
          ...(options.date_format ? { dateFormat: options.date_format } : {}),
          ...(options.currency ? { currency: options.currency } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof UserDataFileError || error instanceof CampaignImportError) return failure(error.message);
      throw error;
    }
  }
  return { files, imports };
}

const reportHandler = async (input: unknown, context: ToolExecutionContext): Promise<unknown> => {
  const parsed = CampaignReportInputSchema.safeParse(input);
  if (!parsed.success) return failure(`Invalid campaign_report input: ${issues(parsed.error)}`);
  const request = parsed.data;
  if (request.date_from && request.date_to && request.date_from > request.date_to) return failure("date_from is after date_to.");
  const loaded = await loadExports(request.file_paths, context, request, CAMPAIGN_REPORT_TOOL_NAME);
  if ("result" in loaded) return loaded;
  const groupBy = request.group_by ?? "campaign";
  const skipped = loaded.imports.flatMap((entry) => entry.skipped);
  const all = loaded.imports.flatMap((entry) => entry.records);
  const filtered = filterCampaignRecords(all, request);
  skipped.push(...filtered.dropped);
  const computation = computeCampaignReport(filtered.kept, groupBy);
  const sources: CampaignReportOutput["sources"] = loaded.imports.map((entry, index) => {
    const file = loaded.files[index]!;
    const used = filtered.kept.filter((record) => record.file === entry.file);
    const dates = entry.records.map((record) => record.date).filter((date): date is string => Boolean(date)).sort();
    return {
      file: entry.file,
      sha256: file.sha256,
      modifiedAt: file.modifiedAt,
      headerLine: entry.headerLine,
      rowsRead: entry.rowsRead,
      rowsUsed: used.length,
      rowsSkipped: entry.skipped.length,
      columns: Object.fromEntries(Object.entries(entry.columns)) as Record<string, string>,
      ignoredColumns: entry.ignoredColumns,
      dateRange: dates.length > 0 ? { from: dates[0]!, to: dates.at(-1)! } : null,
    };
  });
  const limits = [...ATTRIBUTION_LIMITS];
  if (filtered.kept.some((record) => record.currency === null)) {
    limits.push("Some rows state no currency and none was given, so their money figures carry no currency.");
  }
  return CampaignReportOutputSchema.parse({
    groupBy,
    sources,
    groups: computation.groups,
    totals: computation.totals,
    observations: computation.observations,
    skipped,
    variants: (request.variants ?? []).map(checkVariant),
    attributionLimits: limits,
  });
};

const changeFileHandler = async (input: unknown, context: ToolExecutionContext): Promise<unknown> => {
  const parsed = CampaignChangeFileInputSchema.safeParse(input);
  if (!parsed.success) return failure(`Invalid campaign_change_file input: ${issues(parsed.error)}`);
  const request = parsed.data;
  if (!request.output_path.toLowerCase().endsWith(".csv")) return failure("output_path must name a .csv file.");
  const loaded = await loadExports(request.file_paths, context, {}, CAMPAIGN_CHANGE_FILE_TOOL_NAME);
  if ("result" in loaded) return loaded;
  const records = loaded.imports.flatMap((entry) => entry.records);
  const built = buildChangeFile(records, request.account_label, request.changes);
  if (built.errors.length > 0) return failure(`No file was written. ${built.errors.join(" ")}`);
  const port = context.fileSystemPort;
  if (!port) return failure("campaign_change_file needs file access in this session.");
  const target = resolveWorkspacePath({
    inputPath: request.output_path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const exists = await port
    .stat({ path: target, ...(context.traceContext ? { trace: context.traceContext } : {}) }, { signal: context.abortSignal })
    .then(() => true)
    .catch(() => false);
  if (exists) return failure(`${request.output_path} already exists; nothing was written. Choose a new file name.`);
  let written;
  try {
    written = await port.writeTextFile(
      { path: target, content: built.csv, createParents: true, exclusive: true, ...(context.traceContext ? { trace: context.traceContext } : {}) },
      { signal: context.abortSignal },
    );
  } catch (error) {
    return failure(`The change file could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
  return CampaignChangeFileOutputSchema.parse({
    path: request.output_path,
    account: request.account_label,
    rows: built.changes.length,
    changes: built.changes,
    bytesWritten: written.bytesWritten,
  });
};

const COMMON = {
  resultBudget: { maxInlineBytes: 400_000, maxModelBytes: 120_000, strategy: "truncate" as const, preview: { maxBytes: 120_000, direction: "head" as const } },
  timeout: { defaultMs: 60_000, maxMs: 60_000, allowCallOverride: false as const },
  trace: { required: true as const, propagateToAdapters: true, recordInput: "summary" as const, recordOutput: "summary" as const },
};

export const campaignReportToolEntry: ToolEntry = {
  capability: "Measure ad campaigns from exports the user supplied, with row-level attribution",
  metadata: {
    name: CAMPAIGN_REPORT_TOOL_NAME,
    description: REPORT_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 60_000,
    maxOutputBytes: 400_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: reportHandler,
  formatModelContent: (output) => formatCampaignReport(output),
  inputSchema: CampaignReportInputJsonSchema,
  outputSchema: CampaignReportOutputJsonSchema,
  runtimeInputSchema: CampaignReportInputSchema,
  runtimeOutputSchema: CampaignReportOutputSchema,
  permission: {
    permission: "read",
    reason: "campaign_report only reads the export files the user supplied; it opens no socket and writes nothing",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "campaign_report was cancelled" },
  ...COMMON,
};

export const campaignChangeFileToolEntry: ToolEntry = {
  capability: "Write an explicitly reviewed campaign change file for the user to import",
  metadata: {
    name: CAMPAIGN_CHANGE_FILE_TOOL_NAME,
    description: CHANGE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 60_000,
    maxOutputBytes: 400_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: changeFileHandler,
  formatModelContent: (output) => formatCampaignChangeFile(output),
  inputSchema: CampaignChangeFileInputJsonSchema,
  outputSchema: CampaignChangeFileOutputJsonSchema,
  runtimeInputSchema: CampaignChangeFileInputSchema,
  runtimeOutputSchema: CampaignChangeFileOutputSchema,
  permission: {
    permission: "edit",
    reason: "campaign_change_file writes the reviewed change file named in output_path; the user imports it into the ad platform themselves",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    alwaysAsk: true,
    askOptions: { allowAlways: false },
    patternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "campaign_change_file was cancelled" },
  ...COMMON,
};
