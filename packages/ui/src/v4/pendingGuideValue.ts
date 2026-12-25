// Pending-guide projection value for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only projects the
// snapshot queue; no pane state is written.
import { projectPendingGuideQueue } from "@/v4/pendingGuideProjection.js";

export interface PendingGuideValueInput {
  snapshot: { queue: Parameters<typeof projectPendingGuideQueue>[0] } | null | undefined;
}

export function resolvePendingGuideValue({ snapshot }: PendingGuideValueInput): { pendingGuideProjection: ReturnType<typeof projectPendingGuideQueue> | null } {
  const pendingGuideProjection = snapshot ? projectPendingGuideQueue(snapshot.queue) : null;
  return { pendingGuideProjection };
}
