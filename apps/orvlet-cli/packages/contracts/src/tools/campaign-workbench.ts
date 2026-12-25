// ============================================================
// campaign_report / campaign_change_file — campaign measurement and reviewed change files
// from exports the user supplies (specs/campaign-workbench.md, parity row 1521). No advertiser
// account, no advertising API, nothing uploaded.
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const CAMPAIGN_REPORT_TOOL_NAME = "campaign_report";
export const CAMPAIGN_CHANGE_FILE_TOOL_NAME = "campaign_change_file";
/** Largest export file read (bytes). */
export const CAMPAIGN_EXPORT_MAX_BYTES = 5 * 1024 * 1024;
export const CAMPAIGN_GROUP_BY = ["campaign", "ad_group", "ad", "date", "channel"] as const;
export const CAMPAIGN_VARIANT_PLATFORMS = ["google_rsa", "meta", "generic"] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use an ISO date (YYYY-MM-DD).");
const currencyCode = z.string().regex(/^[A-Za-z]{3}$/u, "Use a three-letter ISO 4217 currency code.");

export const CampaignVariantSchema = z
  .object({
    id: z.string().min(1).max(80),
    platform: z.enum(CAMPAIGN_VARIANT_PLATFORMS),
    headlines: z.array(z.string().max(500)).max(30),
    descriptions: z.array(z.string().max(2000)).max(30),
    final_url: z.string().max(2048).optional(),
  })
  .strict();
export type CampaignVariant = z.infer<typeof CampaignVariantSchema>;

export const CampaignReportInputSchema = z
  .object({
    file_paths: z.array(z.string().min(1)).min(1).max(10).describe("Campaign report exports the user supplied (.csv, .tsv or .txt)"),
    group_by: z.enum(CAMPAIGN_GROUP_BY).optional().describe("How rows are grouped (default campaign)"),
    campaign: z.string().max(200).optional().describe("Only rows whose campaign name contains this text"),
    date_from: isoDate.optional(),
    date_to: isoDate.optional(),
    date_format: z.enum(["iso", "mdy", "dmy"]).optional().describe("Needed when the export uses slash dates"),
    currency: currencyCode.optional().describe("Currency to assume when the export states none"),
    variants: z.array(CampaignVariantSchema).max(20).optional().describe("Creative drafts to check against the platform's text limits"),
  })
  .strict();
export type CampaignReportInput = z.infer<typeof CampaignReportInputSchema>;
export const CampaignReportInputJsonSchema = lazyToolJsonSchema(CampaignReportInputSchema);

export const CampaignRowRefSchema = z.object({ file: z.string(), line: contractInteger().positive() }).strict();
export type CampaignRowRef = z.infer<typeof CampaignRowRefSchema>;

const nullableNumber = z.number().nullable();

export const CampaignMoneySchema = z
  .object({
    /** ISO currency, or null when the export states none. */
    currency: z.string().nullable(),
    cost: nullableNumber,
    value: nullableNumber,
    cpc: nullableNumber,
    cpa: nullableNumber,
    roas: nullableNumber,
  })
  .strict();

export const CampaignGroupSchema = z
  .object({
    key: z.string(),
    impressions: nullableNumber,
    clicks: nullableNumber,
    conversions: nullableNumber,
    ctr: nullableNumber,
    conversionRate: nullableNumber,
    money: z.array(CampaignMoneySchema),
    /** Why a ratio is null (keyed by metric). */
    notes: z.array(z.string()),
    rows: z.array(CampaignRowRefSchema),
  })
  .strict();
export type CampaignGroup = z.infer<typeof CampaignGroupSchema>;

export const CampaignSourceSchema = z
  .object({
    file: z.string(),
    sha256: z.string(),
    modifiedAt: z.string().nullable(),
    headerLine: contractInteger().positive(),
    rowsRead: contractInteger().nonnegative(),
    rowsUsed: contractInteger().nonnegative(),
    rowsSkipped: contractInteger().nonnegative(),
    columns: z.record(z.string(), z.string()),
    ignoredColumns: z.array(z.string()),
    dateRange: z.object({ from: z.string(), to: z.string() }).strict().nullable(),
  })
  .strict();

export const CampaignSkippedSchema = z.object({ file: z.string(), line: contractInteger().positive(), reason: z.string() }).strict();

export const CampaignVariantCheckSchema = z
  .object({
    id: z.string(),
    platform: z.enum(CAMPAIGN_VARIANT_PLATFORMS),
    ok: z.boolean(),
    issues: z.array(z.string()),
    headlines: z.array(z.object({ text: z.string(), length: contractInteger().nonnegative(), limit: contractInteger().positive().nullable() }).strict()),
    descriptions: z.array(z.object({ text: z.string(), length: contractInteger().nonnegative(), limit: contractInteger().positive().nullable() }).strict()),
  })
  .strict();
export type CampaignVariantCheck = z.infer<typeof CampaignVariantCheckSchema>;

export const CampaignReportOutputSchema = z
  .object({
    groupBy: z.enum(CAMPAIGN_GROUP_BY),
    sources: z.array(CampaignSourceSchema),
    groups: z.array(CampaignGroupSchema),
    totals: CampaignGroupSchema,
    observations: z.array(z.object({ text: z.string(), rows: z.array(CampaignRowRefSchema) }).strict()),
    skipped: z.array(CampaignSkippedSchema),
    variants: z.array(CampaignVariantCheckSchema),
    attributionLimits: z.array(z.string()),
  })
  .strict();
export type CampaignReportOutput = z.infer<typeof CampaignReportOutputSchema>;
export const CampaignReportOutputJsonSchema = lazyToolJsonSchema(CampaignReportOutputSchema);

export const CampaignChangeSchema = z
  .object({
    action: z.enum(["set_budget", "pause", "enable", "add_ad"]),
    campaign: z.string().min(1).max(300),
    ad_group: z.string().min(1).max(300).optional(),
    budget: z.number().positive().optional(),
    currency: currencyCode.optional(),
    headlines: z.array(z.string().max(500)).max(30).optional(),
    descriptions: z.array(z.string().max(2000)).max(30).optional(),
    final_url: z.string().max(2048).optional(),
    reason: z.string().min(1).max(500),
  })
  .strict();
export type CampaignChange = z.infer<typeof CampaignChangeSchema>;

export const CampaignChangeFileInputSchema = z
  .object({
    file_paths: z.array(z.string().min(1)).min(1).max(10).describe("The exports the changes are based on"),
    account_label: z.string().min(1).max(200).describe("The ad account the user names; shown in the approval and the file"),
    output_path: z.string().min(1).describe("A new .csv file in the workspace; an existing file is never overwritten"),
    changes: z.array(CampaignChangeSchema).min(1).max(100),
  })
  .strict();
export type CampaignChangeFileInput = z.infer<typeof CampaignChangeFileInputSchema>;
export const CampaignChangeFileInputJsonSchema = lazyToolJsonSchema(CampaignChangeFileInputSchema);

export const CampaignChangeFileOutputSchema = z
  .object({
    path: z.string(),
    account: z.string(),
    rows: contractInteger().nonnegative(),
    changes: z.array(
      z
        .object({
          action: z.string(),
          campaign: z.string(),
          adGroup: z.string().nullable(),
          previous: z.string().nullable(),
          next: z.string().nullable(),
          evidence: z.array(CampaignRowRefSchema),
        })
        .strict(),
    ),
    bytesWritten: contractInteger().nonnegative(),
  })
  .strict();
export type CampaignChangeFileOutput = z.infer<typeof CampaignChangeFileOutputSchema>;
export const CampaignChangeFileOutputJsonSchema = lazyToolJsonSchema(CampaignChangeFileOutputSchema);
