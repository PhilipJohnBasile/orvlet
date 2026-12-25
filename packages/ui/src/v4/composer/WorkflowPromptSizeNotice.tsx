// "Workflows need Full prompt size" notice (specs/dynamic-workflows.md, "Compact prompt size").
import {
  TID_WORKFLOW_PROMPT_SIZE_DISMISS,
  TID_WORKFLOW_PROMPT_SIZE_NOTICE,
  TID_WORKFLOW_PROMPT_SIZE_USE_FULL,
} from "@orvlet/shared";
import { InfoIcon } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button.js";
import type { WorkflowPromptSizeGateState } from "@/v4/composer/useWorkflowPromptSizeGate.js";

export const WorkflowPromptSizeNotice = memo(function WorkflowPromptSizeNotice({
  state,
  onUseFull,
  onDismiss,
}: {
  state: WorkflowPromptSizeGateState | null;
  onUseFull: () => void;
  onDismiss: () => void;
}) {
  const useFullRef = useRef<HTMLButtonElement>(null);
  const notice = state?.notice;
  // The notice replaces the send the user just asked for, so its action takes the focus (also when
  // the same command is sent again): Enter or Space switches, Tab reaches Dismiss, Escape dismisses.
  // Deferred one task: the editor's own Enter handling runs after this commit and would take the
  // focus back.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => useFullRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!state) return null;
  const { pending, error } = state;
  return (
    <div
      role="alert"
      data-testid={TID_WORKFLOW_PROMPT_SIZE_NOTICE}
      className="flex flex-wrap items-center gap-2 px-3 pb-2 text-ui-sm text-foreground"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }
      }}
    >
      <InfoIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
      <span className="min-w-0 flex-1">
        Workflows need Full prompt size for {state.notice.modelId}.
        {error ? <span className="ml-1 text-destructive">Could not switch: {error}</span> : null}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7"
        disabled={pending}
        data-testid={TID_WORKFLOW_PROMPT_SIZE_DISMISS}
        onClick={onDismiss}
      >
        Dismiss
      </Button>
      <Button
        ref={useFullRef}
        type="button"
        variant="outline"
        size="sm"
        className="h-7"
        disabled={pending}
        data-testid={TID_WORKFLOW_PROMPT_SIZE_USE_FULL}
        onClick={onUseFull}
      >
        {pending ? "Switching…" : "Use Full for this model"}
      </Button>
    </div>
  );
});
