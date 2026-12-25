import { appControlTaskPendingReadResultSchema, withoutPrivateShellRows, type AppControlTaskPendingReadResult } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { V4ConversationContextValue } from "./V4ConversationContext.js";

/** Read the owner's current projection only; no answer drafts, credentials or response callbacks. */
export function projectTaskPendingContents(snapshot: ConversationSnapshot): AppControlTaskPendingReadResult {
  const publicRows = new Set(withoutPrivateShellRows(snapshot.rows.window).map((row) => row.rowId));
  const pending = snapshot.pendingInteractions.filter((entry) => entry.payload.kind === "permission" || entry.payload.kind === "userInput");
  const result = appControlTaskPendingReadResultSchema.parse({ taskId: snapshot.sessionId, total: pending.length,
    requests: pending.slice(0, 20).map((entry) => {
      const payload = entry.payload;
      if (payload.kind !== "permission" && payload.kind !== "userInput") throw new Error("Unexpected pending request kind");
      const redacted = (entry.anchorRowId !== null && !publicRows.has(entry.anchorRowId)) || (payload.kind === "userInput" && (payload.sensitive === true || Boolean(payload.mcpElicitationUrl)));
      if (redacted) return { kind: payload.kind, message: "A private or sensitive request waits in the task's window.", redacted: true, truncated: false };
      const message = payload.kind === "permission" ? payload.summary : payload.prompt;
      const detail = payload.kind === "permission" ? { detail: payload.detail, display: payload.display }
        : { questions: payload.questions, options: payload.options, schema: payload.schema };
      const detailsJson = JSON.stringify(detail);
      return { kind: payload.kind, ...(payload.toolName ? { toolName: payload.toolName.slice(0, 300) } : {}),
        message: message.slice(0, 8_000), detailsJson: detailsJson.slice(0, 16_000), redacted: false,
        truncated: message.length > 8_000 || detailsJson.length > 16_000 };
    }),
  });
  // Leave space inside the shared16KB model output limit, including JSON escaping and UTF8.
  const bytes = () => new TextEncoder().encode(JSON.stringify(result)).length;
  while (bytes() > 12_000) {
    const request = [...result.requests].reverse().find((entry) => (entry.detailsJson?.length ?? 0) > 0 || entry.message.length > 120);
    if (!request) { result.requests.pop(); continue; }
    request.truncated = true;
    if (request.detailsJson) request.detailsJson = request.detailsJson.slice(0, Math.floor(request.detailsJson.length / 2));
    else request.message = request.message.slice(0, Math.floor(request.message.length / 2));
  }
  return result;
}

export async function readTaskPendingContents(layer: V4ConversationContextValue["layer"], taskId: string): Promise<AppControlTaskPendingReadResult> {
  const lease = layer.acquire(taskId);
  try {
    for (let waited = 0; waited < 15_000; waited += 250) {
      const state = lease.store.getState();
      if (state.status === "live" && state.snapshot?.sessionId === taskId) return projectTaskPendingContents(state.snapshot);
      if ((state.status === "error" || state.status === "closed")) throw new Error("The pending request owner is disconnected.");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("The pending request owner could not be reached.");
  } finally { lease.release(); }
}
