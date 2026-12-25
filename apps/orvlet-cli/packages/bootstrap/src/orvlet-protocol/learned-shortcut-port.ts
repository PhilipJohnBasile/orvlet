// Learned shortcut replay (specs/learned-shortcut-replay.md): the agent-side port. Before a model
// call the runtime asks the owning Host for the exact recorded steps of the request text; the Host
// owns the store, and the agent runs the steps through its ordinary executor and approvals. There
// is no model method here.
import { orvletLearnedShortcutMatchResponseSchema, type LearnedShortcutMatchPort } from "@orvlet/shared/learned-shortcuts";
import { orvletProtocolMethods } from "@orvlet/shared";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

export function createProtocolLearnedShortcutPort(
  context: OrvletProtocolAgentServerContext,
): LearnedShortcutMatchPort {
  return {
    match(input) {
      return context.requestClient(
        orvletProtocolMethods.interactionLearnedShortcut,
        input,
        orvletLearnedShortcutMatchResponseSchema,
      );
    },
  };
}
