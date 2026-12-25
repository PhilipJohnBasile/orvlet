// Progress and failure details of a managed engine row (specs/managed-engine-installs-row-1631.md):
// while an install runs, every planned step with done / running / waiting; after a failure, the plain
// sentence, the last 20 output lines, Copy log and Show full log (Main opens its local log file).
import { useState } from "react";
import { CheckIcon, CircleIcon, Loader2Icon } from "lucide-react";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

const SHOWN_LINES = 20;

export function ManagedEngineProgress({ engine }: { engine: ManagedEngineStatus }) {
  const operation = engine.operation;
  if (!operation) return null;
  const steps = operation.steps ?? [];
  return (
    <div role="status" className="mt-1 space-y-1 text-ui-sm text-foreground" data-testid={`managed-engine-operation-${engine.engine}`}>
      <p className="flex items-center gap-1.5">
        <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
        {operation.step} ({operation.stepIndex + 1} of {operation.stepCount})
      </p>
      {steps.length > 1 ? (
        <ol className="space-y-0.5 pl-1" data-testid={`managed-engine-steps-${engine.engine}`}>
          {steps.map((label, index) => {
            const state = index < operation.stepIndex ? "done" : index === operation.stepIndex ? "running" : "waiting";
            return (
              <li key={label} data-step-state={state} className={state === "waiting" ? "flex items-center gap-1.5 text-foreground-subtle" : "flex items-center gap-1.5"}>
                {state === "done" ? (
                  <CheckIcon className="size-3.5 text-success" aria-hidden="true" />
                ) : state === "running" ? (
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <CircleIcon className="size-3" aria-hidden="true" />
                )}
                <span className="min-w-0 break-words">
                  {index + 1}. {label}
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

export function ManagedEngineFailure({ controller, engine }: { controller: ManagedEnginesController; engine: ManagedEngineStatus }) {
  const [note, setNote] = useState<string | null>(null);
  if (!engine.message) return null;
  const lines = engine.logTail ?? [];
  const copy = async () => {
    try {
      await navigator.clipboard.writeText([engine.message, "", ...lines].join("\n"));
      setNote("Copied the message and the last output lines.");
    } catch {
      setNote("The log could not be copied.");
    }
  };
  const showFull = async () => {
    setNote(null);
    try {
      await controller.api.openLog?.({ engine: engine.engine });
    } catch (reason) {
      setNote(plainManagedEngineError(reason));
    }
  };
  return (
    <div className="min-w-0 space-y-1" data-testid={`managed-engine-message-${engine.engine}`}>
      <p role="alert" className="break-words text-ui-sm text-destructive">
        {engine.message}
      </p>
      {lines.length > 0 ? (
        <div className="space-y-1 text-ui-xs text-foreground-subtle">
          <p>Last {Math.min(lines.length, SHOWN_LINES)} output lines:</p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface p-2 font-mono" data-testid={`managed-engine-log-tail-${engine.engine}`}>
            {lines.slice(-SHOWN_LINES).join("\n")}
          </pre>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {lines.length > 0 ? (
          <Button type="button" size="sm" variant="outline" data-testid={`managed-engine-copy-log-${engine.engine}`} onClick={() => void copy()}>
            Copy log
          </Button>
        ) : null}
        {engine.hasLog && controller.api.openLog ? (
          <Button type="button" size="sm" variant="outline" data-testid={`managed-engine-full-log-${engine.engine}`} onClick={() => void showFull()}>
            Show full log
          </Button>
        ) : null}
        {note ? <span className="text-ui-xs text-foreground-subtle">{note}</span> : null}
      </div>
    </div>
  );
}
