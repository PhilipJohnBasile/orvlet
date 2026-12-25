/**
 * The hardware plan shown before a Studio run starts (specs/studio.md, S-3): this Mac with the memory
 * it actually has and the expected output size, a runner environment when configured, and an external
 * route when configured. Only states what exists; remote runs require their own review and approval.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CloudIcon, LaptopIcon, RefreshCw, ServerIcon } from "lucide-react";
import type { TrainingRequest, TrainingResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";

type LoadState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; message: string };

export function StudioHardwarePlan({
  call,
  remoteRecipe,
  planText,
  outputBytes,
  onOpenTrainTools,
}: {
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  remoteRecipe: boolean;
  planText?: string;
  outputBytes?: number;
  onOpenTrainTools: () => void;
}) {
  const { providerSettingsService } = useServices();
  const [memoryState, setMemoryState] = useState<LoadState<{ totalBytes: number; chipName?: string }>>({ status: "loading" });
  const [runnerState, setRunnerState] = useState<LoadState<number>>({ status: "loading" });
  const [externalState, setExternalState] = useState<LoadState<number>>({ status: "loading" });
  const gen = useRef({ memory: 0, runner: 0, external: 0 });

  const loadMemory = useCallback(() => {
    const ticket = ++gen.current.memory;
    setMemoryState({ status: "loading" });
    void providerSettingsService
      .getLocalMachineMemory()
      .then((value) => {
        if (ticket !== gen.current.memory) return;
        setMemoryState({
          status: "ready",
          value: { totalBytes: value.totalBytes, ...(value.chipName ? { chipName: value.chipName } : {}) },
        });
      })
      .catch((error: unknown) => {
        if (ticket !== gen.current.memory) return;
        setMemoryState({ status: "error", message: getErrorMessage(error) || "Could not read this Mac's memory." });
      });
  }, [providerSettingsService]);

  const loadRunner = useCallback(() => {
    const ticket = ++gen.current.runner;
    setRunnerState({ status: "loading" });
    void call({ op: "listRunnerTraining" })
      .then((result) => {
        if (ticket !== gen.current.runner) return;
        if (!result.runnerTraining) {
          setRunnerState({ status: "error", message: "Could not load runner environments." });
          return;
        }
        setRunnerState({ status: "ready", value: result.runnerTraining.environments.length });
      })
      .catch((error: unknown) => {
        if (ticket !== gen.current.runner) return;
        setRunnerState({ status: "error", message: getErrorMessage(error) || "Could not load runner environments." });
      });
  }, [call]);

  const loadExternal = useCallback(() => {
    const ticket = ++gen.current.external;
    setExternalState({ status: "loading" });
    void call({ op: "listExternalTraining" })
      .then((result) => {
        if (ticket !== gen.current.external) return;
        if (!result.externalTraining) {
          setExternalState({ status: "error", message: "Could not load external providers." });
          return;
        }
        setExternalState({ status: "ready", value: result.externalTraining.profiles.length });
      })
      .catch((error: unknown) => {
        if (ticket !== gen.current.external) return;
        setExternalState({ status: "error", message: getErrorMessage(error) || "Could not load external providers." });
      });
  }, [call]);

  useEffect(() => {
    const currentGen = gen.current;
    loadMemory();
    return () => {
      currentGen.memory += 1;
    };
  }, [loadMemory]);

  useEffect(() => {
    const currentGen = gen.current;
    loadRunner();
    loadExternal();
    return () => {
      currentGen.runner += 1;
      currentGen.external += 1;
    };
  }, [loadExternal, loadRunner]);

  const runnerCount = runnerState.status === "ready" ? runnerState.value : 0;
  const externalCount = externalState.status === "ready" ? externalState.value : 0;

  return (
    <div className="space-y-2.5" data-testid="studio-hardware-plan">
      <div className="text-ui-sm font-medium text-foreground">Where it will run</div>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface text-ui-sm">
        <li
          data-testid="studio-plan-this-mac"
          className="flex items-start gap-2.5 px-3.5 py-2.5 text-foreground"
        >
          <LaptopIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--color-success)]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="font-medium">This Mac</span> ·{" "}
            {memoryState.status === "loading" ? (
              "reading this Mac's memory…"
            ) : memoryState.status === "error" ? (
              <span role="status" className="text-destructive" data-testid="studio-plan-memory-error">
                {memoryState.message}
              </span>
            ) : (
              `${memoryState.value.chipName ?? "This Mac"}, ${Math.round((memoryState.value.totalBytes / 1000 ** 3) * 10) / 10} GB unified memory`
            )}
            {outputBytes !== undefined ? ` · expected build ~${formatBytes(outputBytes)} on disk` : ""}
            {planText ? ` · ${planText}` : ""}
          </div>
          {memoryState.status === "error" ? (
            <Button type="button" size="sm" variant="outline" data-testid="studio-plan-memory-retry" onClick={loadMemory}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Retry
            </Button>
          ) : null}
        </li>
        <li
          data-testid="studio-plan-runner"
          className={`flex items-start gap-2.5 px-3.5 py-2.5 ${runnerCount > 0 || runnerState.status === "error" ? "text-foreground" : "text-foreground-subtle"}`}
        >
          <ServerIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="font-medium">Runner</span> ·{" "}
            {runnerState.status === "loading" ? (
              "checking…"
            ) : runnerState.status === "error" ? (
              <span role="status" className="text-destructive" data-testid="studio-plan-runner-error">
                {runnerState.message}
              </span>
            ) : runnerState.value > 0 ? (
              `${runnerState.value} environment${runnerState.value === 1 ? "" : "s"} configured`
            ) : (
              "none configured"
            )}
            {runnerState.status === "ready"
              ? !remoteRecipe
                ? " · this recipe runs on this Mac only"
                : runnerState.value
                  ? ""
                  : " · add one in Settings → Environments"
              : ""}
          </div>
          {runnerState.status === "error" ? (
            <Button type="button" size="sm" variant="outline" data-testid="studio-plan-runner-retry" onClick={loadRunner}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Retry
            </Button>
          ) : null}
        </li>
        <li
          data-testid="studio-plan-external"
          className={`flex items-start gap-2.5 px-3.5 py-2.5 ${externalCount > 0 || externalState.status === "error" ? "text-foreground" : "text-foreground-subtle"}`}
        >
          <CloudIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="font-medium">External</span> ·{" "}
            {externalState.status === "loading" ? (
              "checking…"
            ) : externalState.status === "error" ? (
              <span role="status" className="text-destructive" data-testid="studio-plan-external-error">
                {externalState.message}
              </span>
            ) : externalState.value > 0 ? (
              `${externalState.value} provider${externalState.value === 1 ? "" : "s"} configured`
            ) : (
              "none configured"
            )}
            {externalState.status === "ready"
              ? !remoteRecipe
                ? " · this recipe runs on this Mac only"
                : externalState.value
                  ? ""
                  : " · add one in Training & lab → Runs & Compute"
              : ""}
          </div>
          {externalState.status === "error" ? (
            <Button type="button" size="sm" variant="outline" data-testid="studio-plan-external-retry" onClick={loadExternal}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Retry
            </Button>
          ) : null}
        </li>
      </ul>
      {runnerCount > 0 || externalCount > 0 ? (
        <button
          type="button"
          className="text-ui-xs text-foreground-subtle underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpenTrainTools}
        >
          Review a runner or external upload in Training &amp; lab
        </button>
      ) : null}
    </div>
  );
}
