import { useCallback, useEffect, useState } from "react";
import { ActivityIcon, DownloadIcon, FolderOpen, SquareIcon } from "lucide-react";
import type {
  IPlatformService,
  PerformanceTraceAction,
  PerformanceTraceState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import {
  acceptPerformanceTraceState,
  describePerformanceTrace,
} from "@/settings/performanceTraceModel.js";

export type PerformanceTracePlatform = Pick<
  IPlatformService,
  | "getPerformanceTraceState"
  | "controlPerformanceTrace"
  | "onPerformanceTraceStateChanged"
  | "openInFileManager"
>;

export function PerformanceTraceSettings({ platform }: { platform: PerformanceTracePlatform }) {
  const [state, setState] = useState<PerformanceTraceState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = useCallback((next: PerformanceTraceState) => {
    setState((current) => acceptPerformanceTraceState(current, next));
  }, []);
  useEffect(() => {
    let active = true;
    const receive = (next: PerformanceTraceState) => {
      if (active) accept(next);
    };
    const unsubscribe = platform.onPerformanceTraceStateChanged?.(receive);
    void platform
      .getPerformanceTraceState?.()
      .then(receive)
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [accept, platform]);
  if (!platform.controlPerformanceTrace || !platform.getPerformanceTraceState) return null;

  const run = async (action: PerformanceTraceAction) => {
    setPending(true);
    setError(null);
    try {
      accept(await platform.controlPerformanceTrace!(action));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  const phase = state?.phase;
  const canStart = phase === "idle" || phase === "file-failed";
  const canStop = phase === "recording" || phase === "stop-failed";
  const canSave = phase === "ready";
  return (
    <SettingsSubsection
      title="Performance trace"
      description="Record local rendering and JavaScript timings to investigate slow behavior. Traces may include URLs, file paths, and function names. They stay on this computer and are never uploaded."
    >
      <div className="space-y-3 px-4 py-3" data-testid="settings-performance-trace">
        <p className="text-ui-sm text-foreground-subtle" role="status">
          {state ? describePerformanceTrace(state) : "Loading trace status…"}
        </p>
        {error || state?.error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {error ?? state?.error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={pending || !canStart}
            onClick={() => void run("start")}
            data-testid="performance-trace-start"
          >
            <ActivityIcon className="size-4" />
            Start recording
          </Button>
          <Button
            variant="outline"
            disabled={pending || !canStop}
            onClick={() => void run("stop")}
            data-testid="performance-trace-stop"
          >
            <SquareIcon className="size-4" />
            {phase === "stop-failed" ? "Retry stop" : "Stop recording"}
          </Button>
          <Button
            variant="outline"
            disabled={pending || !canSave}
            onClick={() => void run("save")}
            data-testid="performance-trace-save"
          >
            <DownloadIcon className="size-4" />
            Save trace…
          </Button>
          {state?.recoveryDirectory ? (
            <Button
              variant="ghost"
              onClick={() => {
                void platform
                  .openInFileManager(state.recoveryDirectory)
                  .catch((cause: unknown) =>
                    setError(cause instanceof Error ? cause.message : String(cause)),
                  );
              }}
            >
              <FolderOpen className="size-4" />
              Open trace folder
            </Button>
          ) : null}
        </div>
        {state?.tracePath ? (
          <p className="break-all font-mono text-ui-xs text-foreground-subtlest">
            Local recovery path: {state.tracePath}
          </p>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
