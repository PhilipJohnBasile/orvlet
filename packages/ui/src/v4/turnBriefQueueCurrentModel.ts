// Turn-brief enablement and queue current-model projections for
// SessionPane (extracted from SessionPane.tsx, row 3494). Pure:
// only reshapes the snapshot config; no pane state is written.
export interface TurnBriefQueueCurrentModelInput {
  snapshot: {
    config: {
      turnBriefs?: { enabled?: boolean };
      modelSelection?: { providerId?: string; modelId?: string };
      provider?: string;
      model?: string;
    };
  } | null | undefined;
}

export function resolveTurnBriefQueueCurrentModel({ snapshot }: TurnBriefQueueCurrentModelInput) {
  const turnBriefsEnabled = snapshot?.config.turnBriefs?.enabled;
  // Queue rows name a model only when it differs from the session's current one.
  const queueCurrentProviderId = snapshot?.config.modelSelection?.providerId ?? snapshot?.config.provider ?? undefined;
  const queueCurrentModelId = snapshot?.config.modelSelection?.modelId ?? snapshot?.config.model ?? undefined;
  return { turnBriefsEnabled, queueCurrentProviderId, queueCurrentModelId };
}
