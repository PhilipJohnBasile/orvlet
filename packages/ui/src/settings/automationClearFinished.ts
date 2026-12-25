/* "Clear finished" on the Automations page (ledger row 2442; specs/scheduled-tasks.md "Interface").
   A task is finished when its lifecycle is completed or failed; active and paused tasks are kept. */
import { resolveAutomationStatusKind } from "./automationFormat.js";

type FinishedAutomationLike = Parameters<typeof resolveAutomationStatusKind>[0];

export function selectFinishedAutomations<T extends FinishedAutomationLike>(
  automations: readonly T[],
): readonly T[] {
  return automations.filter((automation) => {
    const kind = resolveAutomationStatusKind(automation);
    return kind === "completed" || kind === "failed";
  });
}
