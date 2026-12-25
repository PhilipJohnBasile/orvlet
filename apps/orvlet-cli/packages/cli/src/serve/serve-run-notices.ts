// What a client that resumes its event stream is told besides the events after `after`
// (specs/sdk-host-control.md, row 1824). These are not log entries: they carry the newest sequence
// number and are shown to that client only.
import type { PendingApprovalView, ServeEvent } from "./run-types.js";

export function resumeNotices(input: {
  after: number;
  reinit: boolean;
  /** The first sequence number the log still holds, and the newest one. */
  first: number;
  last: number;
  /** The run's state, sent again when the client re-initializes. */
  state: Record<string, unknown>;
  /** Approvals that are still waiting; each is delivered again on a re-initialized stream. */
  approvals: Iterable<PendingApprovalView & { resolve?: unknown }>;
}): ServeEvent[] {
  const { after, first, last } = input;
  const notices: ServeEvent[] = [];
  const at = new Date().toISOString();
  // A notice when events the client never saw have been dropped from the log.
  if (after + 1 < first) {
    notices.push({
      seq: first - 1,
      type: "history_truncated",
      at,
      data: { requestedAfter: after, firstAvailableSeq: first, missedEvents: first - 1 - after },
    });
  }
  if (input.reinit) {
    notices.push({ seq: last, type: "run_state", at, data: input.state });
    for (const approval of input.approvals) {
      const { resolve: _resolve, ...view } = approval;
      notices.push({ seq: last, type: "approval_requested", at, data: { ...view, redelivered: true } });
    }
  }
  return notices;
}
