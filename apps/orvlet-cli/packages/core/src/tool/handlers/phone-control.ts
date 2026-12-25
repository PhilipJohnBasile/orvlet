// ============================================================
// PhoneControl tool (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706)
// ============================================================
//
// Offered only to the main task of a conversation with an active Allow this chat grant. The owning
// Local Host holds the grant (15 minutes, 40 actions, pause after 3 unchanged screens), re-reads the
// phone before every action, compares it with the observation the model acted on, and dispatches.
// Results are bounded accessible labels and bounds; screenshots never reach the model. Every
// control action asks for approval and is not skipped by Full access.

import {
  PHONE_CONTROL_TOOL_NAME,
  PhoneControlInputJsonSchema,
  PhoneControlInputSchema,
  PhoneControlToolOutputJsonSchema,
  PhoneControlToolOutputSchema,
  type PhoneControlInput,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type { OrvletPhoneControlExecuteParams, OrvletPhoneControlExecuteResult, PhoneControlGrantView } from "@orvlet/shared/phone-control";
import type { ToolEntry, ToolInputValidationResult, ToolRuntimePermissionCapability } from "../types.js";

const MAX_OUTPUT_BYTES = 48_000;

const CONTROL_PERMISSION: ToolPermissionSpec = {
  permission: "phone_control",
  reason: "Controls the phone the user allowed for this chat",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: [],
  denyPriority: "beforeAsk",
  fullAccessAsks: true,
};

/** `observe` only reads the screen: it does not ask and works in plan mode. */
export function resolvePhoneControlPermissionCapability(input: unknown): ToolRuntimePermissionCapability | undefined {
  if ((input as { action?: unknown } | null)?.action !== "observe") return undefined;
  return {
    readOnly: true,
    destructive: false,
    needsApproval: false,
    riskLevel: "low",
    sideEffectScope: "none",
    permission: { permission: "read", needsApproval: false, riskLevel: "low", sideEffectScope: "none" },
  };
}

/** The Host command for a validated input, or a refusal message. */
export function phoneControlCommand(input: PhoneControlInput): OrvletPhoneControlExecuteParams["command"] | string {
  if (input.action === "observe") return { kind: "observe" };
  if (!input.observation_id) return "Pass the observation_id of the latest observe.";
  const observationId = input.observation_id;
  switch (input.action) {
    case "tap":
      return input.target ? { kind: "act", observationId, action: { kind: "tap", targetId: input.target } } : "tap needs target (a control id from observe).";
    case "type":
      return input.target && input.text
        ? { kind: "act", observationId, action: { kind: "type", targetId: input.target, text: input.text } }
        : "type needs target (a focused text field id from observe) and text.";
    case "swipe":
      return input.from_x !== undefined && input.from_y !== undefined && input.to_x !== undefined && input.to_y !== undefined
        ? { kind: "act", observationId, action: { kind: "swipe", fromX: input.from_x, fromY: input.from_y, toX: input.to_x, toY: input.to_y } }
        : "swipe needs from_x, from_y, to_x and to_y.";
    case "home":
    case "back":
      return { kind: "act", observationId, action: { kind: "navigate", button: input.action } };
  }
}

/** Compact text for the model: grant budget, lock state and one control per line. */
export function formatPhoneControlResult(result: OrvletPhoneControlExecuteResult): string {
  if (!result.ok) return `Phone control refused: ${result.error}`;
  const observation = result.observation;
  const minutes = Math.max(0, Math.round((result.expiresAt - Date.now()) / 60_000));
  const lines = [
    `observation_id: ${observation.observationId}`,
    `app: ${observation.foregroundApp} · screen ${observation.dimensions.width}x${observation.dimensions.height} · ${observation.lockState}${observation.isPasswordScreen ? " · password screen (no input allowed)" : ""}`,
    `grant: ${result.actionsRemaining} actions left, about ${minutes} min${result.pausedForUnchanged ? " · PAUSED after three unchanged screens; ask the user" : ""}`,
    ...observation.elements.map(
      (element) =>
        `[${element.id}] ${element.role}${element.focused ? " (focused)" : ""} "${element.label}" @${Math.round(element.bounds.x)},${Math.round(element.bounds.y)},${Math.round(element.bounds.width)},${Math.round(element.bounds.height)}`,
    ),
  ];
  return lines.join("\n");
}

export function createPhoneControlToolEntry(grant: PhoneControlGrantView): ToolEntry {
  const device = grant.platform === "android-adb" ? `the Android phone ${grant.device}` : `the iPhone at ${grant.device}`;
  return {
    capability: "Control the phone allowed for this chat",
    metadata: {
      name: PHONE_CONTROL_TOOL_NAME,
      description: [
        `Control ${device}, which the user allowed for this chat (at most 40 actions within 15 minutes).`,
        "First call observe to read the screen's controls; then tap, type, swipe, home or back with that observation_id. Every action re-reads the screen and is refused if it changed, is locked or shows a password field; observe again then.",
        "Never type passwords or payment details. This chat is phone-local: only models on this Mac can continue it.",
      ].join(" "),
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 60_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const parsed = PhoneControlInputSchema.parse(input);
      const port = context.phoneControlPort;
      if (!port) return { text: "Phone control is available only in the Orvlet desktop app on this Mac." };
      const command = phoneControlCommand(parsed);
      if (typeof command === "string") return { text: command };
      const result = await port.execute({ sessionId: String(context.sessionId), command, signal: context.abortSignal });
      return { text: formatPhoneControlResult(result) };
    },
    validateInput: (input): ToolInputValidationResult => {
      const parsed = PhoneControlInputSchema.safeParse(input);
      if (!parsed.success) return { result: false, errorCode: 1, message: parsed.error.issues[0]?.message ?? "Invalid input." };
      const command = phoneControlCommand(parsed.data);
      return typeof command === "string" ? { result: false, errorCode: 1, message: command } : { result: true };
    },
    resolvePermissionCapability: resolvePhoneControlPermissionCapability,
    formatModelContent: (output) => (output as { text: string }).text,
    inputSchema: PhoneControlInputJsonSchema,
    runtimeInputSchema: PhoneControlInputSchema,
    outputSchema: PhoneControlToolOutputJsonSchema,
    runtimeOutputSchema: PhoneControlToolOutputSchema,
    permission: CONTROL_PERMISSION,
    resultBudget: {
      maxInlineBytes: MAX_OUTPUT_BYTES,
      maxModelBytes: MAX_OUTPUT_BYTES,
      strategy: "truncate",
      preview: { maxBytes: MAX_OUTPUT_BYTES, direction: "head" },
    },
    timeout: { defaultMs: 60_000, maxMs: 90_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "The phone action was cancelled" },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}
