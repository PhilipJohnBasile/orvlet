import { extensionResultDisplayPayloadSchema } from "./extension-result-display.js";
import { shellFileObservationsSchema } from "./shell-file-observations.js";
import { z } from "zod";
import { conveneCouncilDisplaySchema } from "@orvlet/shared/orvlet-protocol";
import { contractInteger } from "../schema-integer.js";

import {
  CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS,
  CreateWorkflowCausalityGraphSchema,
  createWorkflowToolResultDisplayDiagnosticSchema,
} from "./create-workflow.js";
import {
  evalWorkflowSnippetToolResultDisplayPayloadSchema,
  getWorkflowRunToolResultDisplayPayloadSchema,
  listModelsToolResultDisplayPayloadSchema,
  listWorkflowRunsToolResultDisplayPayloadSchema,
  resumeWorkflowRunToolResultDisplayPayloadSchema,
  savedWorkflowListToolResultDisplayPayloadSchema,
} from "./workflow-observation-display.js";

export const COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION = 1;
export const TASK_OUTPUT_DISPLAY_MAX_STATUS_CHARS = 64;
export const TASK_OUTPUT_DISPLAY_MAX_OUTPUT_CHARS = 2_000;
export const MCP_TOOL_DISPLAY_MAX_NAME_CHARS = 256;
export const MCP_TOOL_DISPLAY_MAX_DESCRIPTION_CHARS = 4 * 1024;

export const applicationIconLocatorSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("darwin-bundle-id"), value: z.string().trim().min(1).max(512) })
    .strict(),
  z
    .object({
      kind: z.literal("windows-executable-path"),
      value: z.string().trim().min(1).max(32_768),
    })
    .strict(),
  z.object({ kind: z.literal("windows-aumid"), value: z.string().trim().min(1).max(512) }).strict(),
]);

// Computer Use display schemas below are retained only so persisted historical session rows
// still parse; this build has no Computer Use runtime and nothing produces them.
export const cuaTargetAppDisplaySchema = z
  .object({
    schemaVersion: z.literal(1),
    displayName: z.string().trim().min(1).max(512).optional(),
    iconLocators: z.array(applicationIconLocatorSchema).max(3),
  })
  .strict();

export const cuaRequestAccessStatusDisplaySchema = z
  .object({
    schemaVersion: z.literal(1),
    platform: z.literal("darwin"),
    grantOwner: z.string().trim().min(1).max(512),
    accessibility: z.enum(["granted", "stale", "denied"]),
    screenRecording: z.enum(["granted", "denied", "unknown"]),
  })
  .strict();

// The CreateWorkflow display diagnostic length limits and content schema have moved to create-workflow.ts
// (the display payloads of create_workflow and eval_workflow_snippet duplicate this, so they are wrapped here.)

export const toolResultDisplayDiffHunkSchema = z
  .object({
    oldStart: contractInteger(),
    oldLines: contractInteger(),
    newStart: contractInteger(),
    newLines: contractInteger(),
    lines: z.array(z.string()),
  })
  .strict();

export const fileDiffToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("file_diff"),
    filePath: z.string().min(1),
    additions: contractInteger().nonnegative(),
    deletions: contractInteger().nonnegative(),
    structuredPatch: z.array(toolResultDisplayDiffHunkSchema),
    truncated: z.boolean().optional(),
  })
  .strict();

/** Several files changed by one call (ApplyPatch, ast_edit; specs/patch-and-structural-edit-tools.md). */
export const FILE_DIFFS_DISPLAY_MAX_FILES = 50;

export const fileDiffsToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("file_diffs"),
    files: z
      .array(
        z
          .object({
            filePath: z.string().min(1),
            additions: contractInteger().nonnegative(),
            deletions: contractInteger().nonnegative(),
            structuredPatch: z.array(toolResultDisplayDiffHunkSchema),
            truncated: z.boolean().optional(),
          })
          .strict(),
      )
      .max(FILE_DIFFS_DISPLAY_MAX_FILES),
    /** Files left out of `files` because of the limit. */
    omittedFiles: contractInteger().nonnegative().optional(),
  })
  .strict();

export const localAgentMessageToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("local_agent_message"),
    status: z.enum(["success", "failed"]),
    error: z.string().optional(),
    message: z.string().optional(),
  })
  .strict();

export const taskStopToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("task_stop"),
    taskId: z.string().min(1),
    taskType: z.string().min(1),
    command: z.string().min(1).optional(),
    message: z.string().min(1),
    truncated: z.boolean().optional(),
  })
  .strict();

export const taskOutputToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("task_output"),
    retrievalStatus: z.enum(["success", "not_ready", "timeout"]),
    taskStatus: z.string().min(1).max(TASK_OUTPUT_DISPLAY_MAX_STATUS_CHARS).optional(),
    output: z.string().min(1).max(TASK_OUTPUT_DISPLAY_MAX_OUTPUT_CHARS).optional(),
    truncated: z.literal(true).optional(),
  })
  .strict();

export const respondToCoordinatorToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("respond_to_coordinator"),
    status: z.enum(["success", "failed"]),
  })
  .strict();

export const cuaToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("cua"),
    schemaVersion: z.literal(1),
    toolName: z.string().min(1),
    status: z.enum(["success", "failed"]),
    // Legacy v1 history records duplicate ToolCallRow.input; it is still accepted only for backward compatibility, and new producers no longer write it.
    input: z.string().optional(),
    structuredContent: z.string().optional(),
    text: z.string().optional(),
    errorCode: z.string().optional(),
    suggestedAction: z.string().optional(),
    targetApp: cuaTargetAppDisplaySchema.optional(),
    permissionStatus: cuaRequestAccessStatusDisplaySchema.optional(),
    media: z
      .array(
        z
          .object({
            mimeType: z.string().min(1),
            // 256 KiB is the maximum base64 length after original image encoding; the total budget is enforced by the projector.
            data: z.string().min(1).max(349_528).optional(),
            artifactUri: z.string().min(1).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

/**
 * Historical node_repl cell target identity written by the retired Computer Use bridge.
 * Retained only so persisted rows still parse; nothing produces it any more.
 */
export const nodeReplCuaAppDisplaySchema = z
  .object({
    appKey: z.string().trim().min(1).max(2_048),
    displayName: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

export const browserVerificationDisplayReceiptSchema = z.object({
  verificationId: z.string().uuid(),
  label: z.string().trim().min(1).max(200),
  checkedUrl: z.string().max(32_768),
  checkedAt: z.number().int().nonnegative(),
  outcome: z.enum(["passed", "failed", "error", "cancelled", "stale"]),
  message: z.string().max(2_000).optional(),
  workspaceKey: z.string().min(1),
  remoteSessionId: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  browserId: z.string().min(1),
  browserGeneration: z.number().int().nonnegative(),
  tabId: z.string(),
  revealToken: z.string().max(512).optional(),
}).strict();

export const nodeReplImageToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("node_repl_images"),
    // images is optional because historical rows may carry only the retired `app` identity.
    // The kind name is kept as node_repl_images — renaming it would cause persisted rows to be dropped entirely by the strict union.
    images: z
      .array(
        z
          .object({
            base64: z
              .string()
              .min(1)
              .max(200 * 1024),
            mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/iu),
          })
          .strict(),
      )
      .min(1)
      .max(2)
      .optional(),
    app: nodeReplCuaAppDisplaySchema.optional(),
    truncated: z.boolean().optional(),
    source: z.literal("browser_turn_end").optional(),
    verifications: z.array(browserVerificationDisplayReceiptSchema).min(1).max(20).optional(),
  })
  .strict();

export const mcpToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("mcp_tool"),
    serverName: z.string().min(1).max(MCP_TOOL_DISPLAY_MAX_NAME_CHARS),
    toolName: z.string().min(1).max(MCP_TOOL_DISPLAY_MAX_NAME_CHARS),
    description: z.string().min(1).max(MCP_TOOL_DISPLAY_MAX_DESCRIPTION_CHARS).optional(),
    // MCP Apps (specs/mcp-apps.md); keep in sync with packages/shared toolDisplay.ts.
    appResourceUri: z.string().startsWith("ui://").max(2048).optional(),
    externalAppId: z.string().regex(/^acp_[a-f0-9]{32}$/u).optional(),
    appStructuredContentJson: z.string().max(64 * 1024).optional(),
    // A2UI surfaces (specs/a2ui-surfaces.md): the embedded A2UI resource text, bounded.
    a2uiMessagesJson: z.string().max(64 * 1024).optional(),
  })
  .strict();

/**
 * ⚠ This field is collected **cold**, and there is a kind of key above that is not "old client reads one field less", but rather the whole piece display
 * can't verify: two real strict parse points (packages/ui's create-workflow renderer safeParse,
 * and legacy v3's kind check tab) will both be linked to losing the whole tool result. gate the exclusive facts go through **tool input**
 * the channel (this side is not available for all versions of the schema), which the reusable saved source did.
 */
export const createWorkflowToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("create_workflow"),
    ok: z.boolean(),
    errorCount: contractInteger().nonnegative(),
    diagnostics: z
      .array(createWorkflowToolResultDisplayDiagnosticSchema)
      .max(CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS),
    // The tool's output boundary is limited (see the map schema in create-workflow.ts); the display repeats the same contract.
    causalityGraph: CreateWorkflowCausalityGraphSchema.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

// Keep this CLI runtime boundary aligned with the strict shared/bash-output-display.ts contract.
const bashOutputDisplaySchema = z
  .object({
    kind: z.literal("bash_output"),
    fileObservations: shellFileObservationsSchema.optional(),
    output: z.string().max(150_000),
    truncated: z.boolean(),
    outputPath: z.string().min(1).max(32_768).optional(),
  })
  .strict();

export const toolResultDisplayPayloadSchema = z.discriminatedUnion("kind", [
  bashOutputDisplaySchema,
  fileDiffToolResultDisplayPayloadSchema,
  fileDiffsToolResultDisplayPayloadSchema,
  localAgentMessageToolResultDisplayPayloadSchema,
  taskStopToolResultDisplayPayloadSchema,
  taskOutputToolResultDisplayPayloadSchema,
  respondToCoordinatorToolResultDisplayPayloadSchema,
  cuaToolResultDisplayPayloadSchema,
  nodeReplImageToolResultDisplayPayloadSchema,
  mcpToolResultDisplayPayloadSchema,
  createWorkflowToolResultDisplayPayloadSchema,
  conveneCouncilDisplaySchema,
  getWorkflowRunToolResultDisplayPayloadSchema,
  listWorkflowRunsToolResultDisplayPayloadSchema,
  evalWorkflowSnippetToolResultDisplayPayloadSchema,
  savedWorkflowListToolResultDisplayPayloadSchema,
  listModelsToolResultDisplayPayloadSchema,
  resumeWorkflowRunToolResultDisplayPayloadSchema,
  extensionResultDisplayPayloadSchema,
]);

export type FileDiffToolResultDisplayPayload = z.infer<
  typeof fileDiffToolResultDisplayPayloadSchema
>;
export type FileDiffsToolResultDisplayPayload = z.infer<
  typeof fileDiffsToolResultDisplayPayloadSchema
>;
export type LocalAgentMessageToolResultDisplayPayload = z.infer<
  typeof localAgentMessageToolResultDisplayPayloadSchema
>;
export type TaskStopToolResultDisplayPayload = z.infer<
  typeof taskStopToolResultDisplayPayloadSchema
>;
export type TaskOutputToolResultDisplayPayload = z.infer<
  typeof taskOutputToolResultDisplayPayloadSchema
>;
export type RespondToCoordinatorToolResultDisplayPayload = z.infer<
  typeof respondToCoordinatorToolResultDisplayPayloadSchema
>;
export type CuaToolResultDisplayPayload = z.infer<typeof cuaToolResultDisplayPayloadSchema>;
export type ApplicationIconLocator = z.infer<typeof applicationIconLocatorSchema>;
export type CuaTargetAppDisplay = z.infer<typeof cuaTargetAppDisplaySchema>;
export type CuaRequestAccessStatusDisplay = z.infer<typeof cuaRequestAccessStatusDisplaySchema>;
export type NodeReplImageToolResultDisplayPayload = z.infer<
  typeof nodeReplImageToolResultDisplayPayloadSchema
>;
export type McpToolResultDisplayPayload = z.infer<typeof mcpToolResultDisplayPayloadSchema>;
export type CreateWorkflowToolResultDisplayPayload = z.infer<
  typeof createWorkflowToolResultDisplayPayloadSchema
>;
export type NodeReplCuaAppDisplay = z.infer<typeof nodeReplCuaAppDisplaySchema>;

export type ToolResultDisplayPayload = z.infer<typeof toolResultDisplayPayloadSchema>;

export const toolResultReductionMetadataSchema = z
  .object({
    kind: z.enum(["json-table", "diff", "log", "search", "text"]),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    totalLines: contractInteger().nonnegative(),
    keptLines: contractInteger().nonnegative(),
    criticalLines: contractInteger().nonnegative(),
    omittedCriticalLines: contractInteger().nonnegative(),
    originalTokens: contractInteger().nonnegative(),
    reducedTokens: contractInteger().nonnegative(),
  })
  .strict();

export type ToolResultReductionMetadata = z.infer<typeof toolResultReductionMetadataSchema>;

export const toolResultSerializationMetadataSchema = z
  .object({
    truncated: z.boolean(),
    originalBytes: contractInteger().nonnegative(),
    returnedBytes: contractInteger().nonnegative(),
    budgetStrategy: z.enum(["inline", "truncate", "artifact"]),
    artifactPath: z.string().min(1).optional(),
    /** New masked Bash artifact (row 3241); read it only through its retained receipt. */
    outputSanitized: z.literal(true).optional(),
    outputSanitizationGeneration: z.string().optional(),
    /** Content-aware reduction of a saved output (specs/local-model-agent-aids.md "Token accounting"). */
    reduction: toolResultReductionMetadataSchema.optional(),
  })
  .strict();

export type ToolResultSerializationMetadata = z.infer<typeof toolResultSerializationMetadataSchema>;

export const completedToolPartMetadataSchema = z
  .object({
    schemaVersion: z.literal(COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION),
    display: toolResultDisplayPayloadSchema.optional(),
    serialization: toolResultSerializationMetadataSchema.optional(),
    /** Row 1978: the tool result carried file/shell or web/MCP content; restored tasks re-mark from it. */
    untrustedContent: z.enum(["file", "outside"]).optional(),
  })
  .passthrough();

export type CompletedToolPartMetadata = z.infer<typeof completedToolPartMetadataSchema>;

export function parseCompletedToolPartMetadata(
  input: unknown,
): CompletedToolPartMetadata | undefined {
  const scrubbed =
    isPlainRecord(input) && "display" in input
      ? { ...input, display: scrubPersistedDisplay(input.display) }
      : input;
  const result = completedToolPartMetadataSchema.safeParse(scrubbed);
  return result.success ? result.data : undefined;
}

export function parseToolResultDisplayPayload(
  input: unknown,
): ToolResultDisplayPayload | undefined {
  const result = toolResultDisplayPayloadSchema.safeParse(scrubPersistedDisplay(input));
  return result.success ? result.data : undefined;
}

/**
 * Unified cleanup before parsing.
 *
 * display is **absent** from tool's `metadata.display`; after this, every read must be strictly
 * parsed again, and the rendering side has a strict mirror schema for each. The separation must happen on the CLI side,
 * before parsing — the two entry points above are the only places; v4 cold start and session-transcript replay both go through it.
 *
 * Each stripper recognizes only one kind; other kinds are changed by key and parsed the same way.
 */
function scrubPersistedDisplay(display: unknown): unknown {
  return stripProviderStopFromGetWorkflowRunError(stripWithdrawnRefinedNames(display));
}

/**
 * Remove legacy `providerStop` from get_workflow_run.
 *
 * Early builds wrote `providerStop` into display alongside the model channel, and the rendering-side
 * mirror schema only recognized `{code, message}`, so all were rejected. The build side has been changed to carry only
 * code / message; for history that remains persisted, it is re-read on every cold start and only removed here.
 *
 * Only recognize kind get_workflow_run, and only when error is a normal object carrying `providerStop`; when not carried,
 * return error as absent, not as an empty undefined.
 */
function stripProviderStopFromGetWorkflowRunError(display: unknown): unknown {
  if (!isPlainRecord(display) || display.kind !== "get_workflow_run") return display;
  const error = display.error;
  if (!isPlainRecord(error) || !("providerStop" in error)) return display;
  const { providerStop: _dropped, ...rest } = error;
  return { ...display, error: rest };
}

/**
 * Remove removed model refining fields.
 *
 * Legacy persisted create_workflow display for the run and stage may carry `refinedName`,
 * and steps may carry `refinedLabel`. These three fields have been removed from the schema, and both entry points use `.strict()`
 * parsing: an entire old session without first stripping display (the same picture) would be rejected here, not just lose a name.
 *
 * Only recognize create_workflow and payloads carrying causalityGraph; other kinds are parsed the same way, only changing
 * the key, without adding an empty undefined for a missing `phases`.
 */
function stripWithdrawnRefinedNames(display: unknown): unknown {
  if (!isPlainRecord(display) || display.kind !== "create_workflow") return display;
  const graph = display.causalityGraph;
  if (!isPlainRecord(graph)) return display;
  return {
    ...display,
    causalityGraph: {
      ...graph,
      ...("lanes" in graph ? { lanes: withoutKey(graph.lanes, "refinedName") } : {}),
      ...("steps" in graph ? { steps: withoutKey(graph.steps, "refinedLabel") } : {}),
      ...("phases" in graph ? { phases: withoutKey(graph.phases, "refinedName") } : {}),
    },
  };
}

function withoutKey(items: unknown, key: string): unknown {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!isPlainRecord(item) || !(key in item)) return item;
    const { [key]: _dropped, ...rest } = item;
    return rest;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
