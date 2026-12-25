// Blocking-interaction and selection-side-chat key projections for
// SessionPane (extracted from SessionPane.tsx, row 3494). Pure:
// only reshapes snapshot and pane identity; no pane state is written.
import { buildSelectionSideChatKey } from "@/lib/selectionSideChatRuntime.js";

export interface SessionInteractionKeysInput {
  snapshot: {
    pendingInteractions: ReadonlyArray<{ interactionId: string; payload: { kind: string } }>;
  } | null | undefined;
  sessionId: string | null;
  workspaceKey: string;
}

export function resolveSessionInteractionKeys({
  snapshot,
  sessionId,
  workspaceKey,
}: SessionInteractionKeysInput) {
  const blockingInteractionId =
    snapshot?.pendingInteractions.find(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    )?.interactionId ?? null;
  const selectionSideChatKey = sessionId
    ? buildSelectionSideChatKey(workspaceKey, sessionId)
    : null;
  return { blockingInteractionId, selectionSideChatKey };
}
