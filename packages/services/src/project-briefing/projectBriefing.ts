// Catch me up: project briefing service contract (specs/project-briefing.md).
import { ServiceChannels } from "@orvlet/shared";
import type { ProjectBriefingResult } from "@orvlet/shared/project-briefing";
import { createServiceDescriptor } from "../descriptors.js";

export interface ProjectBriefingRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Start of the period (ms); absent means since the last briefing of this project, or 7 days. */
  since?: number;
  /** Summarize the facts with this model; absent means facts only. */
  selection?: { providerId: string; modelId: string; options?: { reasoningLevel?: string } };
}

export interface IProjectBriefingService {
  build(request: ProjectBriefingRequest): Promise<ProjectBriefingResult>;
}

export const IProjectBriefingService = createServiceDescriptor<IProjectBriefingService>(ServiceChannels.ProjectBriefings);
