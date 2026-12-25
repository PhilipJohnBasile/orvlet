// AI completions for the file editor on the Local Host (specs/inline-tab-completion.md).
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type EditorCompletionDescribeRequest,
  type EditorCompletionDescription,
  type EditorCompletionRequest,
  type EditorCompletionResult,
  type EditFlowPathsRequest,
  type EditFlowPathsResult,
  type EditFlowRequest,
  type EditFlowResult,
  type EditSuggestionRequest,
  type EditSuggestionResult,
  type FimComparisonModelOption,
  type FimComparisonRegisterRequest,
  type FimComparisonState,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IEditorCompletionService {
  /** Which provider and model would receive code, and which path (FIM or chat) is used. */
  describe(request: EditorCompletionDescribeRequest): Promise<EditorCompletionDescription>;
  onDynamicCompletionPreview?(requestId: string): Event<string>;
  /** One completion of the code at the cursor. */
  complete(request: EditorCompletionRequest): Promise<EditorCompletionResult>;
  /** An edit of the lines around the cursor (specs/edit-suggestions.md). */
  suggestEdit(request: EditSuggestionRequest): Promise<EditSuggestionResult>;
  /** The intent and remaining steps of the user's edits across files (specs/editor-edit-flow.md). */
  synthesizeEditFlow(request: EditFlowRequest): Promise<EditFlowResult>;
  /** Which files the edit flow may track: real path inside the project, no secrets (metadata only). */
  checkEditFlowPaths(request: EditFlowPathsRequest): Promise<EditFlowPathsResult>;
  /** Aborts a request that is still running (completion, edit or edit flow); unknown ids are ignored. */
  cancel(request: { requestId: string }): Promise<void>;
  /** Row 1716 (specs/inline-completion-comparison.md): the models a comparison can use. */
  listFimComparisonModels(): Promise<FimComparisonModelOption[]>;
  /** The project's registered comparison and its results, if any. */
  getFimComparison(request: { workspacePath: string; workspaceIdentity?: string }): Promise<FimComparisonState>;
  /** Freezes the hole set and the rule; refused once the registered comparison has results. */
  registerFimComparison(request: FimComparisonRegisterRequest): Promise<FimComparisonState>;
  /** Runs the registered comparison once and decides with its rule. */
  runFimComparison(request: { workspacePath: string; workspaceIdentity?: string; contractHash: string }): Promise<FimComparisonState>;
  cancelFimComparison(request: { workspacePath: string; workspaceIdentity?: string }): Promise<void>;
}

export const IEditorCompletionService = createServiceDescriptor<IEditorCompletionService>(ServiceChannels.EditorCompletions);
