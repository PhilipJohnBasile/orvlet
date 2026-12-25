import { HookEventName } from "./hook-inputs.js";
import { z } from "zod";

const PermissionRequestHookDecisionSchema = z.union([
  z.object({
    behavior: z.literal("allow"),
    permissionUpdates: z
      .array(
        z.object({
          type: z.literal("addRules"),
          behavior: z.enum(["allow", "deny", "ask"]),
          rules: z.array(
            z.object({
              toolName: z.string().min(1),
              ruleContent: z.string().optional(),
            }),
          ),
        }),
      )
      .optional(),
    updatedPermissions: z
      .array(
        z.object({
          type: z.literal("addRules"),
          behavior: z.enum(["allow", "deny", "ask"]),
          rules: z.array(
            z.object({
              toolName: z.string().min(1),
              ruleContent: z.string().optional(),
            }),
          ),
        }),
      )
      .optional(),
    updatedInput: z.unknown().optional(),
  }),
  z.object({
    behavior: z.literal("deny"),
    interrupt: z.boolean().optional(),
    message: z.string().optional(),
  }),
]);

export const HookSpecificOutputSchema = z.discriminatedUnion("hookEventName", [
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.PreToolUse),
    permissionDecision: z.enum(["allow", "ask", "deny", "defer"]).optional(),
    permissionDecisionReason: z.string().optional(),
    updatedInput: z.unknown().optional(),
  }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.UserPromptSubmit),
  }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.SessionStart),
  }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.PostToolUse),
    updatedMCPToolOutput: z.unknown().optional(),
    updatedToolOutput: z.unknown().optional(),
  }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.PostToolUseFailure),
  }),
  z.object({
    decision: PermissionRequestHookDecisionSchema.optional(),
    hookEventName: z.literal(HookEventName.PermissionRequest),
  }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.Stop),
  }),
  // Observational events accept an echoed event name; nothing else in their output is used.
  z.object({ hookEventName: z.literal(HookEventName.SubagentStop) }),
  z.object({ hookEventName: z.literal(HookEventName.PreCompact) }),
  z.object({ hookEventName: z.literal(HookEventName.SessionEnd) }),
  z.object({ hookEventName: z.literal(HookEventName.Notification) }),
  z.object({ hookEventName: z.literal(HookEventName.Interrupt) }),
  z.object({
    hookEventName: z.literal(HookEventName.AssistantDisplay),
    displayText: z.string().max(200_000).optional(),
    hide: z.boolean().optional(),
  }),
  z.object({ hookEventName: z.literal(HookEventName.PostCompact) }),
  z.object({ hookEventName: z.literal(HookEventName.CwdChanged) }),
  z.object({ hookEventName: z.literal(HookEventName.FileChanged) }),
  z.object({ hookEventName: z.literal(HookEventName.InstructionsLoaded) }),
  z.object({ hookEventName: z.literal(HookEventName.ConfigChange) }),
  z.object({ hookEventName: z.literal(HookEventName.WorkspaceFolderAdded) }),
  z.object({ hookEventName: z.literal(HookEventName.StopFailure) }),
  z.object({ hookEventName: z.literal(HookEventName.TaskCreated) }),
  z.object({ hookEventName: z.literal(HookEventName.ElicitationResult) }),
  z.object({ hookEventName: z.literal(HookEventName.PermissionDenied) }),
  z.object({ hookEventName: z.literal(HookEventName.PreModelSwitch) }),
  z.object({
    additionalContext: z.string().optional(),
    hookEventName: z.literal(HookEventName.PostModelSwitch),
  }),
]);

export const HookJSONOutputSchema = z.object({
  additionalContext: z.string().optional(),
  additional_context: z.string().optional(),
  continue: z.boolean().optional(),
  decision: z.enum(["approve", "block"]).optional(),
  hookSpecificOutput: HookSpecificOutputSchema.optional(),
  reason: z.string().optional(),
  stopReason: z.string().optional(),
  suppressOutput: z.boolean().optional(),
  systemMessage: z.string().optional(),
});
