// "Runs on" in the automation editor (specs/runner-scheduled-automations-row1361.md): This Mac, or a
// runner environment the user configured, listed with its identity. Chosen when the automation is
// created; an existing automation shows where it runs.
import { useEffect, useState } from "react";
import type { AutomationExecutionTarget, RunnerEnvironmentSummary } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

const THIS_MAC = "this-mac";

export function AutomationRunnerTargetFields({
  className,
  editing,
  value,
  onChange,
}: {
  className?: string;
  /** The stored target of an existing automation; it cannot be changed. */
  editing: AutomationExecutionTarget | "unreadable" | undefined | false;
  value: AutomationExecutionTarget | null;
  onChange: (next: AutomationExecutionTarget | null) => void;
}) {
  const environmentService = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const [environments, setEnvironments] = useState<RunnerEnvironmentSummary[]>([]);
  useEffect(() => {
    if (editing !== false || !environmentService?.listRunnerEnvironments) return;
    let cancelled = false;
    void environmentService
      .listRunnerEnvironments()
      .then((list) => {
        if (!cancelled) setEnvironments(list);
      })
      .catch((error: unknown) => logger.warn("[automations] runner environments could not be listed", error));
    return () => {
      cancelled = true;
    };
  }, [editing, environmentService]);

  if (editing !== false) {
    return (
      <div className={className} data-testid="automation-runs-on">
        <span className="text-ui-sm font-medium">Runs on</span>
        <p className="text-ui-sm text-foreground-subtle">
          {editing === undefined
            ? "This Mac"
            : editing === "unreadable"
              ? "A runner target that cannot be read; this automation does not run until it is created again."
              : `Runner ${editing.environment} (${editing.expectedIdentity}), ${editing.mode} mode, at most ${editing.maxMinutes} minutes`}
        </p>
      </div>
    );
  }
  if (environments.length === 0) return null;
  return (
    <label className={className}>
      <span className="text-ui-sm font-medium">Runs on</span>
      <Select
        value={value ? value.environment : THIS_MAC}
        onValueChange={(next) => {
          const environment = environments.find((entry) => entry.environment.name === next);
          onChange(environment ? { kind: "runner", environment: environment.environment.name, expectedIdentity: environment.identity, mode: "build", maxMinutes: 30 } : null);
        }}
      >
        <SelectTrigger data-testid="automation-runs-on-select" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={THIS_MAC}>This Mac</SelectItem>
          {environments.map((entry) => (
            <SelectItem key={entry.environment.name} value={entry.environment.name}>
              {`Runner ${entry.environment.name} · ${entry.identity}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-ui-xs text-foreground-subtle">
        A runner run snapshots this project and starts one task on the runner over SSH, with the runner&apos;s own models. Anything that would ask is denied; at most 30 minutes.
      </p>
    </label>
  );
}
