// ============================================================
// Registration for tool card renderers: tool identity → specific renderer components
// ============================================================
// Extracted from ToolCallBlocks.tsx: this table grows linearly with the number of tools, and renderContext is configured in one place.
// ToolCallBlocks.tsx exceeds oxlint max-lines(400) (the same precedent as rows.ts → toolDisplay.ts).
// This file is purely dispatch logic, contains no JSX, and does not handle context setup; ToolCallBlocks.tsx only depends on it.

import { EditToolCallBlock } from "@/ToolCallBlocks/renderers/edit.js";
import { AgentToolCallBlock } from "@/ToolCallBlocks/renderers/agent.js";
import { ChangesGroupToolCallBlock } from "@/ToolCallBlocks/renderers/changes-group.js";
import { CreateWorkflowToolCallBlock } from "@/ToolCallBlocks/renderers/create-workflow.js";
import { EscalateToolCallBlock } from "@/ToolCallBlocks/renderers/escalate.js";
import { EvalWorkflowSnippetToolCallBlock } from "@/ToolCallBlocks/renderers/eval-workflow-snippet.js";
import { ExploreToolCallBlock } from "@/ToolCallBlocks/renderers/explore.js";
import { ExecuteToolCallBlock } from "@/ToolCallBlocks/renderers/execute.js";
import { ExecuteGroupToolCallBlock } from "@/ToolCallBlocks/renderers/execute-group.js";
import { OrchestrationGroupToolCallBlock } from "@/ToolCallBlocks/renderers/orchestration-group.js";
import { BuiltinToolCallBlock } from "@/ToolCallBlocks/renderers/builtin-tool.js";
import { readBuiltinToolName } from "@/ToolCallBlocks/renderers/builtin-tool-summary.js";
import { FallbackToolCallBlock } from "@/ToolCallBlocks/renderers/fallback.js";
import { GenerateImageToolCallBlock, isGenerateImageToolCall } from "@/ToolCallBlocks/renderers/generate-image.js";
import { GenerateMediaToolCallBlock, isGenerateMediaToolCall } from "@/ToolCallBlocks/renderers/generate-media.js";
import { GetWorkflowRunToolCallBlock } from "@/ToolCallBlocks/renderers/get-workflow-run.js";
import { ListModelsToolCallBlock } from "@/ToolCallBlocks/renderers/list-models.js";
import { DebugToolCallBlock, isDebugToolCall } from "@/ToolCallBlocks/renderers/debug.js";
import {
  CreateDocumentToolCallBlock,
  isCreateDocumentToolCall,
} from "@/ToolCallBlocks/renderers/create-document.js";
import { PresentToolCallBlock } from "@/ToolCallBlocks/renderers/present.js";
import { isPresentToolCall } from "@/ToolCallBlocks/renderers/presentDeliverables.js";
import {
  PreviewHtmlPageToolCallBlock,
  PublishHtmlPageToolCallBlock,
} from "@/ToolCallBlocks/renderers/publish-html-page.js";
import { isPreviewHtmlPageToolCall, isPublishHtmlPageToolCall } from "@/lib/visualReplies.js";
import { CanvasToolCallBlock } from "@/ToolCallBlocks/renderers/canvas.js";
import { isCanvasToolCall } from "@/ToolCallBlocks/renderers/canvasToolName.js";
import { ListSavedWorkflowsToolCallBlock } from "@/ToolCallBlocks/renderers/list-saved-workflows.js";
import { ListWorkflowRunsToolCallBlock } from "@/ToolCallBlocks/renderers/list-workflow-runs.js";
import { ResumeWorkflowRunToolCallBlock } from "@/ToolCallBlocks/renderers/resume-workflow-run.js";
import { ResolveWorkflowQuestionToolCallBlock } from "@/ToolCallBlocks/renderers/resolve-workflow-question.js";
import { SaveWorkflowToolCallBlock } from "@/ToolCallBlocks/renderers/save-workflow.js";
import {
  isEscalateToolCall,
  isEvalWorkflowSnippetToolCall,
  isGetWorkflowRunToolCall,
  isListModelsToolCall,
  isListSavedWorkflowsToolCall,
  isListWorkflowRunsToolCall,
  isResolveWorkflowQuestionToolCall,
  isResumeWorkflowRunToolCall,
  isSaveWorkflowToolCall,
} from "@/lib/workflowToolNames.js";
import { CuaToolCallBlock, isCuaToolCall } from "@/ToolCallBlocks/renderers/cua.js";
import { CuaGroupToolCallBlock } from "@/ToolCallBlocks/renderers/cua-group.js";
import { GoalToolCallBlock } from "@/ToolCallBlocks/renderers/goal.js";
import { NodeReplToolCallBlock } from "@/ToolCallBlocks/renderers/node-repl.js";
import { McpToolCallBlock, readMcpToolPresentation } from "@/ToolCallBlocks/renderers/mcp.js";
import { PlanGuidanceToolCallBlock } from "@/ToolCallBlocks/renderers/plan-guidance.js";
import { ReadToolCallBlock } from "@/ToolCallBlocks/renderers/read.js";
import { ReadSessionContextToolCallBlock } from "@/ToolCallBlocks/renderers/read-session-context.js";
import { SearchSessionsToolCallBlock } from "@/ToolCallBlocks/renderers/search-sessions.js";
import { ConveneCouncilToolCallBlock } from "@/ToolCallBlocks/renderers/model-council.js";
import { AskAdvisorToolCallBlock } from "@/ToolCallBlocks/renderers/ask-advisor.js";
import {
  ChapterMarkerToolCallBlock,
  SuggestedTaskToolCallBlock,
  resolveSessionAnnotationToolKind,
} from "@/ToolCallBlocks/renderers/session-annotations.js";
import { RespondToCoordinatorToolCallBlock } from "@/ToolCallBlocks/renderers/respond-to-coordinator.js";
import { SearchToolCallBlock } from "@/ToolCallBlocks/renderers/search.js";
import { WebToolCallBlock } from "@/ToolCallBlocks/renderers/web.js";
import { KnowledgeSearchToolCallBlock } from "@/ToolCallBlocks/renderers/knowledge.js";
import { isKnowledgeSearchToolName } from "@/ToolCallBlocks/renderers/knowledgeResults.js";
import { resolveWebToolKind } from "@/ToolCallBlocks/renderers/webResults.js";
import { SendMessageToolCallBlock } from "@/ToolCallBlocks/renderers/send-message.js";
import { SkillToolCallBlock } from "@/ToolCallBlocks/renderers/skill.js";
import { SubmitResultToolCallBlock } from "@/ToolCallBlocks/renderers/submit-result.js";
import { SwitchModeToolCallBlock } from "@/ToolCallBlocks/renderers/switch-mode.js";
import { TaskOutputToolCallBlock } from "@/ToolCallBlocks/renderers/task-output.js";
import { TaskStopToolCallBlock } from "@/ToolCallBlocks/renderers/task-stop.js";
import { TodoToolCallBlock } from "@/ToolCallBlocks/renderers/todo.js";
import { AskQuestionToolCallBlock } from "@/ToolCallBlocks/renderers/ask-question.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

export function resolveToolCallRenderer(context: ToolCallBlockRenderContext) {
  if (context.toolCallNode.toolCall.kind === "changesGroup") {
    return ChangesGroupToolCallBlock;
  }
  if (context.toolCallNode.toolCall.kind === "executeGroup") {
    return ExecuteGroupToolCallBlock;
  }
  if (context.toolCallNode.toolCall.kind === "orchestrationGroup") {
    return OrchestrationGroupToolCallBlock;
  }
  if (context.toolCallNode.toolCall.kind === "cuaGroup") {
    return CuaGroupToolCallBlock;
  }
  if (isCuaToolCall(context.toolCallNode.toolCall)) {
    return CuaToolCallBlock;
  }

  const { toolCall } = context.toolCallNode;
  const identity = resolveToolCallIdentity(toolCall);
  if (readBuiltinToolName(toolCall.toolName ?? toolCall.kind)) return BuiltinToolCallBlock;

  // Chapters and suggested tasks (specs/session-chapters.md, specs/suggested-tasks.md) are not in
  // the known tool table; dispatch them by name.
  const sessionAnnotationKind = resolveSessionAnnotationToolKind(context.toolCallNode.toolCall);
  if (sessionAnnotationKind === "chapter") return ChapterMarkerToolCallBlock;
  if (sessionAnnotationKind !== null) return SuggestedTaskToolCallBlock;
  // GenerateImage (specs/orvlet-engine-images.md): a preview of the saved PNG.
  if (isGenerateImageToolCall(context.toolCallNode.toolCall)) return GenerateImageToolCallBlock;
  // GenerateMedia (specs/media-creation-jobs.md): inline previews for generated images, audio, and video.
  if (isGenerateMediaToolCall(context.toolCallNode.toolCall)) return GenerateMediaToolCallBlock;

  // Two tools that can be reused are first split out by **tool name**, deliberately into a family, for two reasons:
  // They are not currently included in the shared list of known tools (their identity falls back to unknown, so they fall into the raw JSON and card;
  // Once they are registered in the future `workflow` family, the branch below will render them as CreateWorkflow cards.
  // The name determines how both worlds are created.
  if (isSaveWorkflowToolCall(context.toolCallNode.toolCall)) {
    return SaveWorkflowToolCallBlock;
  }
  if (isListSavedWorkflowsToolCall(context.toolCallNode.toolCall)) {
    return ListSavedWorkflowsToolCallBlock;
  }

  // The three observation-class workflow tools are likewise distributed by
  // name and equally placed in the family; they are not in the known tool
  // table (identity falls back to unknown → raw JSON and the card, and the
  // bottom of the workflow family is CreateWorkflow by car — the name is
  // set before registration; after registration, both worlds are
  // established (same reason as workflowToolNames).
  if (isGetWorkflowRunToolCall(context.toolCallNode.toolCall)) {
    return GetWorkflowRunToolCallBlock;
  }
  if (isListWorkflowRunsToolCall(context.toolCallNode.toolCall)) {
    return ListWorkflowRunsToolCallBlock;
  }
  if (isEvalWorkflowSnippetToolCall(context.toolCallNode.toolCall)) {
    return EvalWorkflowSnippetToolCallBlock;
  }
  // ResumeWorkflowRun restores the entrance equally by name (for the same
  // reason: it is not in the known tool table, and the workflow family's
  // bottom is CreateWorkflow by car — the recovery card must be recognized
  // by family before its name).
  if (isResumeWorkflowRunToolCall(context.toolCallNode.toolCall)) {
    return ResumeWorkflowRunToolCallBlock;
  }
  // Model directory is distributed by name: not recognized by name,
  // The card will put the model on that side providerId The beginning `<models>` The text is placed in the chat area.
  if (isListModelsToolCall(context.toolCallNode.toolCall)) {
    return ListModelsToolCallBlock;
  }
  // Office, PDF and LaTeX output (specs/document-skills.md): the file with Preview.
  if (isCreateDocumentToolCall(context.toolCallNode.toolCall)) {
    return CreateDocumentToolCallBlock;
  }
  // present (specs/present-deliverables.md): the deliverables card.
  if (isPresentToolCall(context.toolCallNode.toolCall)) {
    return PresentToolCallBlock;
  }
  // Visual reply (specs/visual-replies.md): a page the agent previewed or published into the task.
  if (isPreviewHtmlPageToolCall(context.toolCallNode.toolCall)) {
    return PreviewHtmlPageToolCallBlock;
  }
  if (isPublishHtmlPageToolCall(context.toolCallNode.toolCall)) {
    return PublishHtmlPageToolCallBlock;
  }
  // Canvas (specs/canvases.md): the living document the agent opened beside the chat.
  if (isCanvasToolCall(context.toolCallNode.toolCall)) {
    return CanvasToolCallBlock;
  }
  // Debug tool (specs/debugging.md "Desktop card"): stop location, stack and variables.
  if (isDebugToolCall(context.toolCallNode.toolCall)) {
    return DebugToolCallBlock;
  }
  // KnowledgeSearch: cited passages instead of the raw tool record (specs/knowledge-collections.md).
  if (isKnowledgeSearchToolName(context.toolCallNode.toolCall.toolName ?? context.toolCallNode.toolCall.kind)) {
    return KnowledgeSearchToolCallBlock;
  }
  // Web search / fetch (Orvlet's tools or a provider-native tool that reaches the timeline) get
  // result cards instead of the generic "Find" line (specs/conversation-actions.md).
  if (
    resolveWebToolKind(
      context.toolCallNode.toolCall.toolName ?? context.toolCallNode.toolCall.kind,
    ) !== null
  ) {
    return WebToolCallBlock;
  }

  // Upgrade to answer two tools the same amount is distributed by name,
  // equally ranked family. They are not in the known tool table (identity
  // back to unknown → raw JSON and the card, and the workflow family's
  // bottom is CreateWorkflow by car — by name judgment "before
  // registration / after registration, the two worlds were established.
  // `escalate` (questions from the sub-agent) and
  // `ResolveWorkflowQuestion` (the main agent answered) have completely
  // different cards, each recognizing its own name.
  if (isEscalateToolCall(context.toolCallNode.toolCall)) {
    return EscalateToolCallBlock;
  }
  if (isResolveWorkflowQuestionToolCall(context.toolCallNode.toolCall)) {
    return ResolveWorkflowQuestionToolCallBlock;
  }
  if ((context.toolCallNode.toolCall.toolName ?? context.toolCallNode.toolCall.kind) === "ConveneCouncil") {
    return ConveneCouncilToolCallBlock;
  }
  // AskAdvisor (specs/advisor-model.md): the advisor's model, tokens and cost.
  if ((context.toolCallNode.toolCall.toolName ?? context.toolCallNode.toolCall.kind) === "AskAdvisor") {
    return AskAdvisorToolCallBlock;
  }

  // The host Node REPL Also passed MCP Registered, therefore, there is the same mcp_tool presentation.
  // General MCP If the distribution is executed first, it will empty the code, the error stack and artifact Special interaction.
  // First to trust tool identity retain Node REPL renderer, Let the rest MCP Use of general exhibition.
  if (identity.family === "node-repl") {
    return NodeReplToolCallBlock;
  }
  if (readMcpToolPresentation(context)) {
    return McpToolCallBlock;
  }

  // The current tool name is already a fixed collection. Continue with the rule of law kind/title If that,
  // sets TodoWrite in Write When the document is written. here first analyze fixed tool identity, Again to press family the distribution;
  // Orvlet The history of the projecting tool form identity resolver unified treatment.
  switch (identity.family) {
    case "plan-guidance":
      return PlanGuidanceToolCallBlock;
    case "agent":
      return AgentToolCallBlock;
    case "todo":
      return TodoToolCallBlock;
    case "ask-user-question":
      return AskQuestionToolCallBlock;
    case "message":
      return identity.toolName === "RespondToCoordinator"
        ? RespondToCoordinatorToolCallBlock
        : SendMessageToolCallBlock;
    case "task-control":
      return identity.toolName === "TaskOutput" ? TaskOutputToolCallBlock : TaskStopToolCallBlock;
    case "skill":
      return SkillToolCallBlock;
    case "workflow":
      // Family in the name of the tool (`message` family, yes
      // RespondToCoordinator, the same precedent): the two workflow tool
      // cards are completely different — one is a script / picture, one is
      // actor results submitted.
      return identity.toolName === "submit_result"
        ? SubmitResultToolCallBlock
        : CreateWorkflowToolCallBlock;
    case "session-context":
      return identity.toolName === "SearchSessions"
        ? SearchSessionsToolCallBlock
        : ReadSessionContextToolCallBlock;
    case "file-read":
      return ReadToolCallBlock;
    case "file-write":
      return EditToolCallBlock;
    case "explore":
      return ExploreToolCallBlock;
    case "switch-mode":
      return SwitchModeToolCallBlock;
    case "search":
      return SearchToolCallBlock;
    case "shell":
      return ExecuteToolCallBlock;
    case "goal":
      return GoalToolCallBlock;
    default:
      return FallbackToolCallBlock;
  }
}
