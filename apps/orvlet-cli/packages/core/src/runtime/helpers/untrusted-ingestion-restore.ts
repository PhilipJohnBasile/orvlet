// A restored task re-marks itself when its history holds a result of an untrusted source, so the
// memory confirmation rule survives a restart (specs/agent-memory.md, "Untrusted content never
// persists unconfirmed").
//
// Row 1978: the marker persisted with the tool result decides; the tool name is consulted only for
// history written before the marker existed (migration).

import { isRuntimeAttachmentEntry } from "../../agent/message-history.js";
import {
  legacyUntrustedIngestionKind,
  markSessionIngestedUntrusted,
} from "../../memory/untrusted-ingestion.js";
import type { AgentRuntimeInternal } from "../internal.js";

export function restoreUntrustedIngestionMark(
  runtime: Pick<AgentRuntimeInternal, "messageHistory"> & { sessionId?: string },
): void {
  if (!runtime.sessionId) return;
  for (const entry of runtime.messageHistory.borrowReadOnlyRuntimeEntries()) {
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "tool") continue;
    const declared =
      entry.untrustedContent ??
      (entry.message.toolName ? legacyUntrustedIngestionKind(entry.message.toolName) : undefined);
    if (markSessionIngestedUntrusted(String(runtime.sessionId), declared)) return;
  }
}
