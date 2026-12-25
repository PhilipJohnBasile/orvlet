// Project instructions and pinned knowledge (specs/project-knowledge.md). Local Host only.
import {
  ServiceChannels,
  type ProjectKnowledgeView,
  type ProjectKnowledgeWorkspaceRef,
  type SaveAgentsMdRequest,
  type SetPinnedKnowledgeRequest,
} from "@orvlet/shared";
import type {
  AlwaysInstructionsView,
  SaveAlwaysInstructionsRequest,
} from "@orvlet/shared/always-instructions";
import { createServiceDescriptor } from "../descriptors.js";

export interface IProjectKnowledgeService {
  getProjectKnowledge(ref: ProjectKnowledgeWorkspaceRef): Promise<ProjectKnowledgeView>;
  /** Writes `<root>/AGENTS.md`; refuses when the file changed since `expectedSha256` was read. */
  saveAgentsMd(request: SaveAgentsMdRequest): Promise<ProjectKnowledgeView>;
  /**
   * Replaces the pin list (add, remove, reorder). Paths may be project-relative or absolute inside
   * the project; they are stored relative with "/" separators.
   */
  setPinnedPaths(request: SetPinnedKnowledgeRequest): Promise<ProjectKnowledgeView>;
  /**
   * Instructions applied every turn (specs/personalization.md): the user's file and, for a local
   * project, the project's file with whether folder trust lets it apply.
   */
  getAlwaysInstructions(ref: {
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<AlwaysInstructionsView>;
  /** Writes one of the files atomically; refuses when it changed since `expectedSha256` was read. */
  saveAlwaysInstructions(request: SaveAlwaysInstructionsRequest): Promise<AlwaysInstructionsView>;
}

export const IProjectKnowledgeService = createServiceDescriptor<IProjectKnowledgeService>(
  ServiceChannels.ProjectKnowledge,
);
