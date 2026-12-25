// Subagents projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps
// the snapshot subagents with the empty fallback;
// no pane state is written.
import { EMPTY_SUBAGENT_PROJECTION } from "./sessionPaneHelpers.js";

export interface SubagentsProjectionInput<TSubagents> {
  snapshot: { subagents?: TSubagents } | null | undefined;
}

export function resolveSubagentsProjection<TSubagents>({ snapshot }: SubagentsProjectionInput<TSubagents>) {
  const subagents = snapshot?.subagents ?? EMPTY_SUBAGENT_PROJECTION;
  return { subagents };
}
