// Before the first message, an external agent's models and options can be loaded on request (row 3095): the agent's
// session opens without a prompt (no model call), its menu appears, and the first message uses that same session.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { ExternalAgentOptionsBar } from "./ExternalAgentOptionsBar.js";
import type { useExternalAgentTaskOptions } from "./useExternalAgentTaskOptions.js";

/** Tasks created by the Load button that still owe their menu: the pane remounts for the new task, so the intent lives outside it. */
const loadAfterCreate = new Set<string>();
export function markLoadAfterCreate(sessionId: string): void { loadAfterCreate.add(sessionId); }

export function ExternalAgentLoadOptions({
  title,
  sessionId,
  control,
  disabled,
  ready,
  createDraft,
}: {
  title: string;
  sessionId: string | null;
  control: ReturnType<typeof useExternalAgentTaskOptions>;
  disabled?: boolean;
  /** The task's agent binding is known to the pane (its snapshot arrived). */
  ready: boolean;
  createDraft: (isCurrent: () => boolean) => Promise<void>;
}) {
  const key = String(sessionId);
  const owner = useRef(key); owner.current = key;
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  useEffect(() => { setCreating(false); setCreateError(undefined); }, [key]);
  // A draft created by the button loads its menu as soon as the task exists and its agent binding is known.
  useEffect(() => {
    if (!sessionId || !ready || !loadAfterCreate.has(sessionId)) return;
    loadAfterCreate.delete(sessionId);
    void control.refresh();
  }, [sessionId, ready, control]);
  if (sessionId && control.options && control.options.options.length > 0) {
    return <ExternalAgentOptionsBar title={title} options={control.options.options} disabled={disabled} busy={control.busy} error={control.error} onSelect={(id, value) => control.select(id, value)} />;
  }
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-ui-sm" data-testid="external-agent-load-options">
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || creating || control.busy}
        data-testid="external-agent-load-options-button"
        onClick={() => {
          if (sessionId) { void control.refresh(); return; }
          setCreating(true); setCreateError(undefined);
          void createDraft(() => owner.current === key).catch((error: unknown) => setCreateError(error instanceof Error ? error.message : `Could not start the ${title} task.`)).finally(() => setCreating(false));
        }}
      >
        Load {title} models and options
      </Button>
      <span className="text-foreground-subtle">Starts {title} without sending a message, so you can choose before the first one.</span>
      {control.error || createError ? <p role="alert" className="text-ui-sm text-destructive">{control.error ?? createError}</p> : null}
    </div>
  );
}
