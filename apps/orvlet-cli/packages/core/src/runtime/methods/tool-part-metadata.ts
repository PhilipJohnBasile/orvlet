import {
  KnowledgeSearchOutputSchema,
  MEMORY_EDIT_TOOL_NAME,
  MEMORY_RETAIN_TOOL_NAME,
  MemoryToolOutputSchema,
} from "@orvlet/contracts";
import {
  COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION,
  type CompletedToolPartMetadata,
  type ToolExecutionResult,
} from "../deps.js";
import { createMcpToolDisplay } from "../../tool/executor/result-display.js";

export function mcpToolPartMetadata(
  presentation:
    | { serverName: string; toolName: string; description?: string }
    | undefined,
): CompletedToolPartMetadata | undefined {
  const display = createMcpToolDisplay(presentation);
  return display
    ? { schemaVersion: COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION, display }
    : undefined;
}

export function completedToolPartMetadata(
  result: ToolExecutionResult,
): CompletedToolPartMetadata {
  const serialization = result.serialization
    ? {
        truncated: result.serialization.truncated,
        originalBytes: result.serialization.originalBytes,
        returnedBytes: result.serialization.returnedBytes,
        budgetStrategy: result.serialization.budgetStrategy,
        ...(result.serialization.artifactPath
          ? { artifactPath: result.serialization.artifactPath }
          : {}),
        ...(result.serialization.outputSanitized
          ? { outputSanitized: true as const }
          : {}),
        ...(result.serialization.outputSanitizationGeneration
          ? { outputSanitizationGeneration: result.serialization.outputSanitizationGeneration }
          : {}),
        ...(result.serialization.reduction ? { reduction: result.serialization.reduction } : {}),
      }
    : undefined;
  const knowledge = result.success && result.toolName === "KnowledgeSearch"
    ? KnowledgeSearchOutputSchema.safeParse(result.output) : undefined;
  // Whether a memory change took effect, so extraction can tell a saved fact from a refused save
  // without reading the model-facing text (specs/agent-memory.md, "The main agent's own memory changes").
  const memoryTool = result.success && (result.toolName === MEMORY_RETAIN_TOOL_NAME || result.toolName === MEMORY_EDIT_TOOL_NAME)
    ? MemoryToolOutputSchema.safeParse(result.output) : undefined;
  return {
    ...(knowledge?.success && knowledge.data.status === "success" ? { knowledgeSearch: knowledge.data } : {}),
    ...(memoryTool?.success ? { memoryTool: { status: memoryTool.data.status } } : {}),
    schemaVersion: COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION,
    ...(result.display ? { display: result.display } : {}),
    ...(serialization ? { serialization } : {}),
    // The call ran after an approval prompt was answered (specs/tool-approvals.md, "Suggested rules
    // from your history"); suggestions read this local fact, nothing else is recorded.
    ...(result.performance?.permissionWaitMs !== undefined ? { approvedAfterPrompt: true } : {}),
    // resume requires recovering the model that was actually read at that time; only rely on the tool_result text
    // They will link in the format shown by the main-path provider, so the new session has structured, sustainable read-state.
    ...(result.readFileStateMetadata ? { readFileState: result.readFileStateMetadata } : {}),
    // Row 1978: the same effect marker extraction and a restored task read.
    ...(result.untrustedContent ? { untrustedContent: result.untrustedContent } : {}),
  };
}
