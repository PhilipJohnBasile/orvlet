// The Git pane's conflict banner (specs/merge-conflicts.md): the operation in progress, the number of
// conflicted files and "Ask the agent to resolve". Orvlet never continues the operation itself.
import { useState } from "react";
import { GitMergeIcon } from "lucide-react";
import { conflictContinueCommand, describeConflictOperation, type GitConflictState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

export function GitPaneConflictBanner({
  state,
  canAskAgent,
  onAskAgent,
}: {
  state: GitConflictState;
  canAskAgent: boolean;
  onAskAgent: () => Promise<boolean>;
}) {
  const [sending, setSending] = useState(false);
  const count = state.files.length;
  const title = state.operation ? `${describeConflictOperation(state.operation)} in progress` : "Unresolved conflicts";
  const command = conflictContinueCommand(state.operation);
  return (
    <div
      className="mx-3 mb-2 flex flex-col gap-2 rounded-md border border-warning/40 bg-surface p-2"
      data-testid="git-conflict-banner"
      role="status"
    >
      <div className="flex items-center gap-2">
        <GitMergeIcon className="size-4 shrink-0 text-warning" />
        <span className="text-ui-base font-medium text-foreground">{title}</span>
        <span className="text-ui-base text-foreground-subtle">
          {count} {count === 1 ? "file has" : "files have"} conflicts
        </span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Orvlet never commits or continues the operation for you.
        {command ? ` Run ${command} yourself when you are done.` : ""}
      </p>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!canAskAgent || sending}
          title={canAskAgent ? undefined : "Open a task in this workspace to ask the agent."}
          data-testid="git-conflict-ask-agent"
          onClick={() => {
            setSending(true);
            void onAskAgent().finally(() => setSending(false));
          }}
        >
          Ask the agent to resolve
        </Button>
        {!canAskAgent ? (
          <span className="text-ui-sm text-foreground-subtlest">Open a task in this workspace to ask the agent.</span>
        ) : null}
      </div>
    </div>
  );
}
