import { z } from "zod";
import { attachmentRefSchema } from "./attachment-ref.js";
import { modelSelectionSchema } from "../model-selection.js";
import { mainAgentProfileIdSchema } from "../agent-profiles.js";
import { permissionProfileRequestSchema } from "../permission-profiles.js";
import { submissionModeSchema } from "./submission.js";
import { orvletProtocolMcpServerSchema } from "../orvlet-protocol/index.js";
import { taskServiceTierSelectionSchema } from "./session-config.js";
import { outputSchemaProblem } from "../run-output.js";

const outputSchemaFieldSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const problem = outputSchemaProblem(value);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const createSessionRequestedConfigSchema = z.object({
  modelSelection: modelSelectionSchema.optional(),
  modelOptions: z
    .record(
      z.string().trim().min(1).max(128),
      z.union([z.string().max(1024), z.number().finite(), z.boolean()]),
    )
    .optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  thought: z.string().optional(),
  followupMode: z.enum(["queue", "guide"]).optional(),
  // Do not reuse the partial snapshot schema: its legacy mode default would override the workspace default.
  mode: z.string().optional(),
  planEnabled: z.boolean().optional(),
  fastMode: z.boolean().optional(),
  serviceTierSelection: taskServiceTierSelectionSchema.optional(),
});

/** Complete createSession payload, kept separate from the aggregate command schema. */
export const createSessionCommandPayloadSchema = z.object({
  workspaceId: z.string(),
  firstInput: z
    .object({
      text: z.string(),
      attachments: z.array(attachmentRefSchema).optional(),
      modelSelection: modelSelectionSchema.optional(),
      mode: submissionModeSchema.optional(),
      planEnabled: z.boolean().optional(),
      // This first message uses the model card instead of its saved task preset (row 2927).
      useModelCardDefaults: z.boolean().optional(),
      // Per-turn tool withholding for the first message (specs/turn-tool-withholding.md).
      toolDisallowlist: z.array(z.string().min(1)).optional(),
      // Caller-supplied JSON Schema requiring `submit_output` on the first turn (specs/typed-turn-outputs.md).
      outputSchema: outputSchemaFieldSchema.optional(),
      // A first message relayed from outside this Mac's own window (a paired phone, a messaging channel,
      // the MCP bridge) runs as a remote-bridge turn (specs/dec-2026-audit-council-upgrades.md, row #3453).
      turnOrigin: z.literal("remote-bridge").optional(),
    })
    .optional(),
  config: createSessionRequestedConfigSchema.optional(),
  // MCP servers are fixed at runtime startup and cannot be added after startup.
  mcpServers: z.array(orvletProtocolMcpServerSchema).optional(),
  // Approved servers inherited from other agent tools are supplied by the Host that owns the workspace.
  // Older CLIs drop this additive key and continue without the inherited servers.
  inheritedMcpServers: z.array(orvletProtocolMcpServerSchema).max(200).optional(),
  // Additive equivalent of the legacy session/create field; older CLI schemas drop the key.
  dynamicWorkflowEnabled: z.boolean().optional(),
  // Older agents drop this key; the desktop offers temporary chats only with temporarySessions support.
  temporary: z.literal(true).optional(),
  // Started from a paired phone (specs/remote-control.md, "Starting tasks from a paired device"): Computer Use
  // app approvals in this session expire after 30 minutes. Older agents drop the key and keep session grants.
  startedFromDispatch: z.literal(true).optional(),
  // Additive profile choices are sent only when the target agent advertises the corresponding capability.
  agentProfile: mainAgentProfileIdSchema.optional(),
  permissionProfile: permissionProfileRequestSchema.optional(),
  // External ACP agents are sent only to a runtime advertising externalAgents.
  externalAgent: z
    .object({ id: z.string().min(1).max(40), worktree: z.boolean(), nativeSessionId: z.string().min(1).max(300).optional(), executionRole: z.enum(["text-only", "read-only"]).optional() })
    .strict()
    .optional(),
});
