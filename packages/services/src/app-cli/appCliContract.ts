// Browser-safe contract of the Local Host's agent-native CLI generation (specs/app-cli-generation.md).
// The implementation (appCliService.ts) writes files and stays out of the browser entry.
import { ServiceChannels } from "@orvlet/shared";
import type { AppCliPlan } from "@orvlet/shared/app-cli-generation";
import { createServiceDescriptor } from "../descriptors.js";

export interface AppCliPlanPreview {
  /** Exactly what will be written, before anything is written. */
  files: Array<{ path: string; content: string }>;
}

export type AppCliGenerateResult = { written: string[] } | { reason: string };

export interface IAppCliService {
  /** Validates the plan and returns the exact bytes to write, or the reason it cannot be generated. Writes nothing. */
  preview(request: { plan: AppCliPlan }): Promise<AppCliPlanPreview | { reason: string }>;
  /** Writes the wrapper and the skill under the local project's `.orvlet/` folder through the guarded write path. */
  generate(request: { workspacePath: string; plan: AppCliPlan }): Promise<AppCliGenerateResult>;
}

export const IAppCliService = createServiceDescriptor<IAppCliService>(ServiceChannels.AppCli);
