/**
 * Settings → Model library → Engine → Recent requests (specs/orvlet-engine.md, "Engine monitor"),
 * with each request's measured flow and the opt-in model-stage measurement of the next request
 * (row 1591, specs/orvlet-engine-request-flow-row-1591.md). Metadata only; nothing leaves this Mac.
 */
import { useCallback, useState } from "react";
import type { IProviderSettingsService, OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatMilliseconds, formatRate, recentRequests, requestTokensText } from "./engineMonitorShared.js";
import { EngineRequestFlowView } from "./EngineRequestFlowView.js";

type Snapshot = NonNullable<OrvletEngineMonitorView["snapshot"]>;

export function EngineRecentRequestsCard({
  service, snapshot, running, onChanged,
}: { service: IProviderSettingsService; snapshot: Snapshot; running: boolean; onChanged: () => void }) {
  const metrics = snapshot.metrics;
  // Recent requests → Flow (row 1591): the open request's flow, and arming the stage measurement.
  const [openFlow, setOpenFlow] = useState<{ service: IProviderSettingsService; id: string }>();
  const openFlowId = openFlow?.service === service ? openFlow.id : undefined;
  const [flowArm, setFlowArm] = useState<{ service: IProviderSettingsService; busy: boolean; error?: string }>();
  const flowArmState = flowArm?.service === service ? flowArm : undefined;
  const changeFlowArm = useCallback((arm: boolean) => {
    setFlowArm({ service, busy: true });
    const action = arm ? service.armOrvletEngineRequestFlow() : service.cancelOrvletEngineRequestFlow();
    void Promise.resolve(action).then(
      () => {
        setFlowArm({ service, busy: false });
        onChanged();
      },
      (armError: unknown) => {
        logger.warn("[ModelLibrary] Changing the model-stage measurement failed", armError);
        setFlowArm({ service, busy: false, error: describe(armError) });
      },
    );
  }, [service, onChanged]);
  return (
    <SettingsGroupCard>
      <div className="px-0 py-3" data-testid="engine-monitor-recent">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-ui-base font-medium text-foreground">Recent requests</p>
          {running ? (
            <span className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle" data-testid="engine-request-flow-arm">
              {snapshot.requestFlow?.measuring
                ? "Measuring model stages…"
                : snapshot.requestFlow?.armed
                  ? "The next MLX request's model stages will be measured."
                  : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={flowArmState?.busy === true || snapshot.requestFlow?.measuring === true}
                onClick={() => changeFlowArm(snapshot.requestFlow?.armed !== true)}
                data-testid="engine-request-flow-arm-button"
              >
                {snapshot.requestFlow?.armed ? "Cancel stage measurement" : "Measure model stages of the next request"}
              </Button>
              {flowArmState?.error ? <span>{flowArmState.error}</span> : null}
            </span>
          ) : null}
        </div>
        {metrics.recent.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No requests since the engine started.</p>
        ) : (
          <div
            className="overflow-x-auto rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
            tabIndex={0}
            role="region"
            aria-label="Recent requests table"
          >
            <table className="w-full text-left text-ui-xs tabular-nums">
              <caption className="sr-only">Recent requests, newest first, in local time</caption>
              <thead className="text-foreground-subtle">
                <tr>
                  <th scope="col" className="py-1 pr-1 font-normal">Time</th>
                  <th scope="col" className="py-1 pr-1 font-normal">Request</th>
                  <th scope="col" className="py-1 pr-1 font-normal">Result</th>
                  <th scope="col" className="py-1 pr-1 font-normal" title="Prompt → output tokens">Tokens</th>
                  <th scope="col" className="py-1 pr-1 font-normal" title="Time to first token">TTFT</th>
                  <th scope="col" className="py-1 pr-1 font-normal">Rate</th>
                  <th scope="col" className="py-1 pr-1 font-normal">Energy</th>
                  <th scope="col" className="py-1 pr-1 font-normal">Duration</th>
                  <th scope="col" className="py-1 font-normal"><span className="sr-only">Flow</span></th>
                </tr>
              </thead>
              <tbody className="text-foreground">
                {recentRequests(metrics.recent).map((entry) => (
                  <tr key={entry.id} className="border-t border-border" data-testid="engine-monitor-request">
                    <td className="py-1 pr-1 font-mono whitespace-nowrap">
                      {new Date(entry.time * 1000).toLocaleTimeString()}
                    </td>
                    <td className="max-w-28 py-1 pr-1">
                      <span className="block truncate font-mono" title={entry.route}>{entry.route}</span>
                      {snapshot.gpuCapture?.last?.path && snapshot.gpuCapture.last.requestId === entry.id ? (
                        <span className="ml-2 text-ui-xs text-icon-blue" data-testid="engine-monitor-request-gpu-trace">
                          GPU trace
                        </span>
                      ) : null}
                      {entry.model ? (
                        <span className="block truncate text-foreground-subtle" title={entry.model}>
                          {entry.model}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-1 pr-1 whitespace-nowrap">
                      <StatusDot
                        tone={entry.outcome === "completed" ? "green" : entry.outcome === "failed" ? "red" : "amber"}
                      />{" "}
                      {entry.outcome}
                      {entry.status ? ` (${entry.status})` : ""}
                      {entry.errorCode ? <span className="block text-foreground-subtle">{entry.errorCode}</span> : null}
                    </td>
                    <td className="py-1 pr-1 font-mono whitespace-nowrap">{requestTokensText(entry)}</td>
                    <td className="py-1 pr-1 font-mono whitespace-nowrap">{formatMilliseconds(entry.timeToFirstTokenMilliseconds)}</td>
                    <td className="py-1 pr-1 font-mono whitespace-nowrap">
                      {formatRate(entry.generationTokensPerSecond)}
                      {entry.gpuPowerLimitWatts ? (
                        <span className="block text-ui-xs text-foreground-subtle">cap {entry.gpuPowerLimitWatts} W</span>
                      ) : null}
                    </td>
                    <td className="py-1 pr-1 font-mono whitespace-nowrap" data-testid="engine-monitor-request-energy">
                      {entry.energyPerTokenMillijoules != null
                        ? `${entry.energyPerTokenMillijoules.toFixed(1)} mJ/tok`
                        : "—"}
                      {entry.gpuPowerWatts != null ? (
                        <span className="block text-ui-xs text-foreground-subtle">{entry.gpuPowerWatts.toFixed(1)} W GPU</span>
                      ) : null}
                    </td>
                    <td className="py-1 pr-1 font-mono whitespace-nowrap">{formatMilliseconds(entry.durationMilliseconds)}</td>
                    <td className="py-1 whitespace-nowrap">
                      {entry.flow ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          aria-pressed={openFlowId === entry.id}
                          onClick={() => setOpenFlow(openFlowId === entry.id ? undefined : { service, id: entry.id })}
                          data-testid="engine-monitor-request-flow"
                        >
                          Flow
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {openFlowId ? (
          <EngineRequestFlowView service={service} requestId={openFlowId} onClose={() => setOpenFlow(undefined)} />
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
