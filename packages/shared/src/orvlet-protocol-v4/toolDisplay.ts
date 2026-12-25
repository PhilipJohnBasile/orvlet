// orvlet-protocol-v4 toolCall display-layer schema.
// Split off from rows.ts: adding to both sides caused rows.ts to trip oxlint max-lines(400).
// This file contains no dependency on rowBaseFields, only a pure display union; rows.ts depends on it one-way, no cycle.
import { z } from "zod";
import { browserVerificationReceiptSchema } from "../browser-use/verification.js";
import { conveneCouncilDisplaySchema } from "../orvlet-protocol/convene-council.js";
import { bashOutputDisplaySchema } from "../bash-output-display.js";
import { timestampSchema } from "./core.js";
import { cuaRequestAccessStatusSchema } from "./cuaPermission.js";
import { toolCallCreateWorkflowDisplaySchema } from "./create-workflow-display.js";
import {
  toolCallEvalWorkflowSnippetDisplaySchema,
  toolCallGetWorkflowRunDisplaySchema,
  toolCallListModelsDisplaySchema,
  toolCallListWorkflowRunsDisplaySchema,
  toolCallSavedWorkflowListDisplaySchema,
  toolCallResumeWorkflowRunDisplaySchema,
} from "./workflow-observation-display.js";

/**
 * node_repl cell Identification of the target ( Computer Use The tool card icon). and CLI contracts of
 * `nodeReplCuaAppDisplaySchema` must be together — both sides are strict, less one field will make the whole piece display being removed.
 */
const toolCallNodeReplCuaAppDisplaySchema = z
  .object({
    appKey: z.string().trim().min(1).max(2_048),
    displayName: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

const toolCallNodeReplImageDisplaySchema = z
  .object({
    kind: z.literal("node_repl_images"),
    // images The option: CUA The pure action cell No screens, but still to carry app The identity. kind The name is not moving,
    // The name change will allow the persistence already row in this strict union The whole school fail.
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
    app: toolCallNodeReplCuaAppDisplaySchema.optional(),
    truncated: z.boolean().optional(),
    source: z.literal("browser_turn_end").optional(),
    verifications: z.array(browserVerificationReceiptSchema).min(1).max(20).optional(),
  })
  .strict();

/**
 * An extension tool's declarative rendering (specs/extensions.md, "Result display"); keep in sync
 * with apps/orvlet-cli/packages/contracts/src/tools/extension-result-display.ts.
 */
export const extensionResultDisplaySchema = z
  .object({
    kind: z.literal("extension_result"),
    extensionId: z.string().min(1).max(256),
    format: z.enum(["markdown", "table"]),
    markdown: z.string().max(50_000).optional(),
    columns: z.array(z.string().max(200)).min(1).max(20).optional(),
    rows: z.array(z.array(z.string().max(1_000)).max(20)).max(200).optional(),
  })
  .strict();
export type ExtensionResultDisplay = z.infer<typeof extensionResultDisplaySchema>;

// toolCall final output structural display model (ported from feat; CUA tools are the branch based on kind:"cua"
// errorCode/suggestedAction/media(screenshot) structured content is brought to the renderer by consume-main beforehand.
// Without this union + the toolOutputSchema.display field, zod validation would strip the agent's display entirely.
// would be stripped, so the UI could never get display?.kind==="cua", and the CUA tool would degrade to fallback rendering.
const toolResultDisplaySchema = z.discriminatedUnion("kind", [
  toolCallNodeReplImageDisplaySchema,
  bashOutputDisplaySchema,
  conveneCouncilDisplaySchema,
  z.object({
    kind: z.literal("file_diff"),
    filePath: z.string().min(1),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    structuredPatch: z.array(
      z.object({
        oldStart: z.number().int(),
        oldLines: z.number().int(),
        newStart: z.number().int(),
        newLines: z.number().int(),
        lines: z.array(z.string()),
      }),
    ),
    truncated: z.boolean().optional(),
  }),
  // Several files changed by one call (ApplyPatch, ast_edit; specs/patch-and-structural-edit-tools.md).
  z.object({
    kind: z.literal("file_diffs"),
    files: z
      .array(
        z.object({
          filePath: z.string().min(1),
          additions: z.number().int().nonnegative(),
          deletions: z.number().int().nonnegative(),
          structuredPatch: z.array(
            z.object({
              oldStart: z.number().int(),
              oldLines: z.number().int(),
              newStart: z.number().int(),
              newLines: z.number().int(),
              lines: z.array(z.string()),
            }),
          ),
          truncated: z.boolean().optional(),
        }),
      )
      .max(50),
    omittedFiles: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("local_agent_message"),
    status: z.enum(["success", "failed"]),
    error: z.string().optional(),
    message: z.string().optional(),
  }),
  z.object({
    kind: z.literal("task_stop"),
    taskId: z.string().min(1),
    taskType: z.string().min(1),
    command: z.string().min(1).optional(),
    message: z.string().min(1),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("task_output"),
    retrievalStatus: z.enum(["success", "not_ready", "timeout"]),
    taskStatus: z.string().min(1).max(64).optional(),
    output: z.string().min(1).max(2_000).optional(),
    truncated: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal("respond_to_coordinator"),
    status: z.enum(["success", "failed"]),
  }),
  z.object({
    kind: z.literal("cua"),
    schemaVersion: z.literal(1),
    toolName: z.string().min(1),
    status: z.enum(["success", "failed"]),
    // The previous v1 snapshot re-carried ToolCallRow.input; it is only accepted for returning history.
    input: z.string().optional(),
    structuredContent: z.string().optional(),
    text: z.string().optional(),
    errorCode: z.string().optional(),
    suggestedAction: z.string().optional(),
    permissionStatus: cuaRequestAccessStatusSchema.optional(),
    targetApp: z
      .object({
        schemaVersion: z.literal(1),
        displayName: z.string().trim().min(1).max(512).optional(),
        iconLocators: z
          .array(
            z.discriminatedUnion("kind", [
              z
                .object({
                  kind: z.literal("darwin-bundle-id"),
                  value: z.string().trim().min(1).max(512),
                })
                .strict(),
              z
                .object({
                  kind: z.literal("windows-executable-path"),
                  value: z.string().trim().min(1).max(32_768),
                })
                .strict(),
              z
                .object({
                  kind: z.literal("windows-aumid"),
                  value: z.string().trim().min(1).max(512),
                })
                .strict(),
            ]),
          )
          .max(3),
      })
      .strict()
      .optional(),
    media: z
      .array(
        z.object({
          mimeType: z.string().min(1),
          data: z.string().min(1).max(349_528).optional(),
          artifactUri: z.string().min(1).optional(),
        }),
      )
      .max(4)
      .optional(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("mcp_tool"),
    serverName: z.string().min(1).max(256),
    toolName: z.string().min(1).max(256),
    description: z
      .string()
      .min(1)
      .max(4 * 1024)
      .optional(),
    // MCP Apps (specs/mcp-apps.md); keep in sync with the CLI contracts.
    appResourceUri: z.string().startsWith("ui://").max(2048).optional(),
    externalAppId: z.string().regex(/^acp_[a-f0-9]{32}$/u).optional(),
    appStructuredContentJson: z.string().max(64 * 1024).optional(),
    // A2UI surfaces (specs/a2ui-surfaces.md): the embedded A2UI resource text, bounded.
    a2uiMessagesJson: z.string().max(64 * 1024).optional(),
  }),
  // buildToolOutput feeds the CLI-side ToolResultDisplayPayload in as toolOutput.display,
  // and this union is strict—create_workflow is not a member, so CreateWorkflow's display would be dropped entirely.
  // Rejected/removed, the tool card degenerates into plain text. The membership table must be kept in sync on both sides (with the contracts in
  // toolResultDisplayPayloadSchema); the toolCall side simply reuses the same schema.
  toolCallCreateWorkflowDisplaySchema,
  // The five workflow tools' display kind + ResumeWorkflowRun's recovery card (also above: with the contracts
  // in sync on both sides; a missing member = the whole piece is removed).
  toolCallGetWorkflowRunDisplaySchema,
  toolCallListWorkflowRunsDisplaySchema,
  toolCallEvalWorkflowSnippetDisplaySchema,
  toolCallSavedWorkflowListDisplaySchema,
  toolCallListModelsDisplaySchema,
  toolCallResumeWorkflowRunDisplaySchema,
  extensionResultDisplaySchema,
]);
export type ToolResultDisplay = z.infer<typeof toolResultDisplaySchema>;

// toolCall's final output is closed head+tail as one unit and truncated beyond that; ref is drawn on demand.
export const toolOutputSchema = z.object({
  text: z.string(),
  display: toolResultDisplaySchema.optional(),
  truncated: z
    .object({
      totalBytes: z.number(),
      ref: z.string(),
    })
    .optional(),
});
export type ToolOutput = z.infer<typeof toolOutputSchema>;

export const toolProgressSchema = z.object({
  bytes: z.number(),
  previewLine: z.string().optional(),
  updatedAt: timestampSchema,
});
export type ToolProgress = z.infer<typeof toolProgressSchema>;

/** Latest progress report of a running MCP tool call (specs/mcp-tool-progress.md). */
export const mcpToolProgressSchema = z
  .object({
    progress: z.number().finite(),
    total: z.number().finite().optional(),
    message: z.string().max(200).optional(),
  })
  .strict();
export type McpToolProgressView = z.infer<typeof mcpToolProgressSchema>;

const toolCallTaskOutputDisplaySchema = z
  .object({
    kind: z.literal("task_output"),
    retrievalStatus: z.enum(["success", "not_ready", "timeout"]),
    taskStatus: z.string().min(1).max(64).optional(),
    output: z.string().min(1).max(2_000).optional(),
    truncated: z.literal(true).optional(),
  })
  .strict();

const toolCallRespondToCoordinatorDisplaySchema = z
  .object({
    kind: z.literal("respond_to_coordinator"),
    status: z.enum(["success", "failed"]),
  })
  .strict();

const toolCallMcpDisplaySchema = z
  .object({
    kind: z.literal("mcp_tool"),
    serverName: z.string().min(1).max(256),
    toolName: z.string().min(1).max(256),
    description: z
      .string()
      .min(1)
      .max(4 * 1024)
      .optional(),
    // MCP Apps (specs/mcp-apps.md); keep in sync with the CLI contracts.
    appResourceUri: z.string().startsWith("ui://").max(2048).optional(),
    externalAppId: z.string().regex(/^acp_[a-f0-9]{32}$/u).optional(),
    appStructuredContentJson: z.string().max(64 * 1024).optional(),
    // A2UI surfaces (specs/a2ui-surfaces.md): the embedded A2UI resource text, bounded.
    a2uiMessagesJson: z.string().max(64 * 1024).optional(),
  })
  .strict();

export const toolCallDisplaySchema = z.discriminatedUnion("kind", [
  toolCallNodeReplImageDisplaySchema,
  toolCallTaskOutputDisplaySchema,
  toolCallRespondToCoordinatorDisplaySchema,
  toolCallMcpDisplaySchema,
  toolCallCreateWorkflowDisplaySchema,
  toolCallGetWorkflowRunDisplaySchema,
  toolCallListWorkflowRunsDisplaySchema,
  toolCallEvalWorkflowSnippetDisplaySchema,
  toolCallSavedWorkflowListDisplaySchema,
  toolCallListModelsDisplaySchema,
  toolCallResumeWorkflowRunDisplaySchema,
]);
export type ToolCallDisplay = z.infer<typeof toolCallDisplaySchema>;
