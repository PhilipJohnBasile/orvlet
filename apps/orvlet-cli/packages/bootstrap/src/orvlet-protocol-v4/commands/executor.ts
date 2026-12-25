// v4 command native executor.
//
// Native order mechanism: the handlers/ registration lists the native order; binder only when supported
// Once complete, the bridge is re-established; the binder side falls back, and each command's native line disappears).
// Complete definition: native handler + L2 closed loop + L3 e2e, and a write route without old protocol code.
import type { CommandEnvelope, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { NATIVE_HANDLERS } from "./handlers/index.js";
import type { V4CommandCoreHost } from "./types.js";
import type { V4CommandAdmission, V4CommandExecutionContext } from "./admission.js";

const SELECTION_SIDE_CHAT_RESTRICTED_COMMANDS = new Set<CommandEnvelope["type"]>([
  "sendGoalCommand",
  "pauseGoal",
  "resumeGoal",
  "editUserQuery",
  "retryTurn",
  "editAssistantMessage",
  "forkAssistant",
  "discardSharedContext",
  "restoreCheckpoint",
]);

class V4SelectionSideChatRestrictedCommandError extends Error {
  readonly reasonCode = "guard.selectionSideChatRestrictedCommand";

  constructor(command: CommandEnvelope["type"]) {
    super(`selection_side_chat Not allowed to execute ${command}`);
    this.name = "V4SelectionSideChatRestrictedCommandError";
  }
}

export { V4SessionNotFoundError } from "./record-access.js";

export class V4CommandExecutor {
  constructor(private readonly host: V4CommandCoreHost) {}

  /** The original command set ( binder The old bridge is completely removed after the fate). */
  supports(type: CommandEnvelope["type"]): boolean {
    return type in NATIVE_HANDLERS;
  }

  async execute(
    envelope: CommandEnvelope,
    admission?: V4CommandAdmission,
    executionContext?: V4CommandExecutionContext,
  ): Promise<CommandResult | undefined> {
    if (
      envelope.sessionId &&
      SELECTION_SIDE_CHAT_RESTRICTED_COMMANDS.has(envelope.type) &&
      this.host.getRecord(envelope.sessionId)?.taskType === "selection_side_chat"
    ) {
      throw new V4SelectionSideChatRestrictedCommandError(envelope.type);
    }
    const handler = NATIVE_HANDLERS[envelope.type as keyof typeof NATIVE_HANDLERS];
    if (!handler) {
      throw new Error(`v4 native executor does not support: ${envelope.type}`);
    }
    // Terminal handoff: no desktop command reaches a task while the terminal drives it.
    if (envelope.sessionId) await this.host.assertSessionNotDrivenElsewhere?.(envelope.sessionId);
    return handler(this.host, {
      ...envelope,
      ...(admission ? { __v4Admission: admission } : {}),
      ...(executionContext ? { __v4ExecutionContext: executionContext } : {}),
    });
  }
}
