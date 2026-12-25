import {
  type ModelSelection,
} from "@orvlet/provider";
import {
  SESSION_ENTRY_MODEL_SELECTION,
  traceContextToLogContext,
} from "@orvlet/contracts";
import type { CreateSessionFacadeDeps } from "./session-facade-types.js";

export async function persistSessionModelSelection(deps: CreateSessionFacadeDeps): Promise<void> {
  if (!deps.sessionStore.saveSessionEntry) return;
  const selection = deps.runtime.getSessionModelSelection();
  if (!selection) return;
  const timestamp = Date.now();
  try {
    await deps.sessionStore.saveSessionEntry({
      id: `${deps.sessionId}:runtime-model-selection`,
      sessionID: deps.sessionId,
      type: SESSION_ENTRY_MODEL_SELECTION,
      touchSession: false,
      time: { created: timestamp, updated: timestamp },
      // The model and the thinking archive is session-local The atomic type is selected; it is immediately stable after the switch entry,
      // You don’t have to wait for the next message, nor will it be read in the cold recovery workspace/draft The latest choice.
      // Simultaneously, the configuration add-on does not represent the new activity of the user, it cannot trigger session.time_updated Become “just now”.
      data: {
        modelId: selection.modelId,
        providerId: selection.providerId,
        ...(selection.options ? { options: selection.options } : {}),
      },
    });
  } catch (error) {
    // The choice is currently runtime Entry into force; failure of the persistence cannot be disguised in reverse as a switch failure, but must leave a production log.
    deps.logger.warn("Session model selection persistence failed", {
      ...traceContextToLogContext(deps.traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "session.model_selection.persist_failed",
      modelId: selection.modelId,
      module: "bootstrap",
      providerId: selection.providerId,
      status: "failed",
      thoughtLevel: selection.options?.reasoningLevel,
    });
  }
}

/** Only to remain provider/model The internal work of the string App facade; not ModelSelection and sequence. */
export function formatLegacyRuntimeModelValue(selection: ModelSelection | undefined): string {
  return selection ? `${selection.providerId}/${selection.modelId}` : "";
}
