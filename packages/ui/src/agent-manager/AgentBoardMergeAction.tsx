// Merge… for a Ready to merge card (specs/agent-manager.md "Board"). It only brings the window's
// existing merge confirmation to the front; the confirmation alone merges.
import type { PullRequestWatchView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { AgentManagerFormat } from "@/agent-manager/agentManagerText.js";
import { requestPullRequestMergeDialog } from "@/pull-request-watch/mergeDialogRequests.js";

export function AgentBoardMergeAction({ view, format }: { view: PullRequestWatchView; format: AgentManagerFormat }) {
  if (!view.ownedByThisHost) {
    return <p className="text-ui-sm text-foreground-subtle">{format("agentManager.merge.otherWindow")}</p>;
  }
  if (!view.mergeOffer && view.autoMerge.enabled) {
    return <p className="text-ui-sm text-foreground-subtle">{format("agentManager.merge.declined")}</p>;
  }
  if (!view.mergeOffer) {
    return <p className="text-ui-sm text-foreground-subtle">{format("agentManager.merge.noOffer")}</p>;
  }
  return (
    <Button
      size="lg"
      variant="outline"
      className="self-start"
      data-testid="agent-manager-merge"
      onClick={() => requestPullRequestMergeDialog(view.watchId)}
    >
      {format("agentManager.merge.action")}
    </Button>
  );
}
