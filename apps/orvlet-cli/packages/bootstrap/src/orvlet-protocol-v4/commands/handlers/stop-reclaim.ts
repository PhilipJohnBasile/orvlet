// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { RewindStrategy, type MessageId } from "@orvlet/contracts";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/**
 * Row #3402: after stopping an active turn via Escape with an empty composer, wait for cancellation
 * to settle and remove the just-sent turn only if zero assistant tokens or tool calls arrived.
 * Failures or disqualifying assistant output fall back cleanly to a normal stop (`undefined`).
 */
export async function tryReclaimUnstartedTurn(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  stoppedTurnId: string | undefined,
  waitForIdle: () => Promise<void>,
): Promise<CommandResult | undefined> {
  if (!host.resolveUnstartedTurnForReclaim || !record.app.runtime?.rewindConversationToMessage) {
    return undefined;
  }
  try {
    await waitForIdle();
    const target = await host.resolveUnstartedTurnForReclaim(record.app.sessionId, stoppedTurnId);
    if (!target) return undefined;
    const rewound = await record.app.runtime.rewindConversationToMessage({
      events: [],
      targetMessageId: target.transcriptMessageId as MessageId,
      traceContext: record.traceContext,
    });
    if (rewound.strategy !== RewindStrategy.ActiveChain) return undefined;
    await host.afterLegacyStateMutation?.(record, "session_rewound");
    return {
      type: "stopReclaimed",
      reclaimedTurnId: target.turnId,
      inputKind: target.inputKind,
      text: target.text,
      ...(target.attachments.length ? { attachments: [...target.attachments] } : {}),
    };
  } catch (error) {
    host.logger?.warn?.("v4 stop reclaim skipped after turn cancellation", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
      stoppedTurnId: stoppedTurnId ?? "",
    });
    return undefined;
  }
}
