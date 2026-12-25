// Skill suggestions after long tasks (specs/skill-suggestions.md). Local Host only; nothing is
// written until the user saves a suggestion.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type RequestSkillReviewRequest,
  type RequestSkillReviewResult,
  type SaveSkillSuggestionRequest,
  type SkillSuggestionState,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISkillSuggestionService {
  getState(): Promise<SkillSuggestionState>;
  /** Writes the suggested SKILL.md; refuses a file that changed since the suggestion was made. */
  saveSuggestion(request: SaveSkillSuggestionRequest): Promise<{ path: string }>;
  dismissSuggestion(params: { suggestionId: string }): Promise<void>;
  /** Turn into skill: review one local task now, without the tool-call threshold (specs/task-quick-actions.md §1). */
  requestReview(request: RequestSkillReviewRequest): Promise<RequestSkillReviewResult>;
  /** Cancels the running review of a task, or every review when no task is given. */
  cancelReview(params: { taskId?: string }): Promise<void>;
  readonly onDidChangeState: Event<SkillSuggestionState>;
}

export const ISkillSuggestionService = createServiceDescriptor<ISkillSuggestionService>(
  ServiceChannels.SkillSuggestions,
);
