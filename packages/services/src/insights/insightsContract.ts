// Browser-safe contract of the Local Host's insights report service (specs/task-history-insights.md).
// The implementation (insightsService.ts) reads task files and must stay out of the browser entry.
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { ProjectTarget } from "../memory/projectHistoryHost.js";
import type { GroundedInsightsObservations } from "./insightsGrounding.js";
import type { InsightsReport } from "./taskHistoryInsights.js";

export interface InsightsGenerated extends GroundedInsightsObservations {
  /** `provider/model` that answered. */
  model: string;
}

export interface IInsightsService {
  /** Reads and analyses the project's saved tasks; no model is called. */
  buildReport(params: ProjectTarget & { since?: number }): Promise<{ reportId: string; report: InsightsReport }>;
  /** The model-written section, from the aggregate report only, with contradicting claims dropped. */
  generate(params: { reportId: string }): Promise<InsightsGenerated>;
  /** Writes the report (and the generated section, if any) as a local HTML file; returns its path. */
  save(params: { reportId: string }): Promise<{ path: string }>;
}

export const IInsightsService = createServiceDescriptor<IInsightsService>(ServiceChannels.Insights);
