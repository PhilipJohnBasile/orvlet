// Settings → Local models → Memory leases (specs/unified-memory-lease-broker.md): enroll external
// engines, order them, Hold memory, and see the current holder, waiters with reasons, unleased
// holders, handoff counts and the local event log. Main owns the broker; this page only reads its
// status and sends explicit commands.
import { useState } from "react";
import type { LocalRuntimeStatus } from "@orvlet/services";
import {
  formatMemoryLeaseBytes,
  normalizeMemoryLeaseBaseUrl,
  type MemoryLeaseRuntime,
  type MemoryLeaseStatus,
} from "@orvlet/shared/memory-lease-broker";
import { Button } from "@/components/ui/button.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { MemoryLeaseCustomEnrollForm, MemoryLeaseHoldForm, MemoryLeaseSettingsForm } from "@/settings/local-models/MemoryLeaseBrokerForms.js";
import { useMemoryLeaseBroker, type MemoryLeaseBrokerController } from "@/settings/local-models/useMemoryLeaseBroker.js";

const ENROLLABLE: Partial<Record<string, MemoryLeaseRuntime>> = {
  ollama: "ollama",
  "lm-studio": "lm-studio",
  "llama.cpp": "llama.cpp",
  "mlx-serve": "mlx-serve",
};

const BOUNDARY: Record<MemoryLeaseStatus["engines"][number]["boundary"], string> = {
  "engine-turn": "drains at the end of the current turn",
  "idle-signal": "drains when its slots report idle",
  "grace-period": "no idle signal: drains after a grace period following its last request",
};

function when(at: number): string {
  return new Date(at).toLocaleTimeString();
}

function Line({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <li className="text-ui-sm leading-5 text-foreground" data-testid={testId}>
      {children}
    </li>
  );
}

function EnginesRow({ controller, status, runtimes }: { controller: MemoryLeaseBrokerController; status: MemoryLeaseStatus; runtimes: readonly LocalRuntimeStatus[] }) {
  const enrolled = new Set(status.engines.map((engine) => engine.baseUrl).filter(Boolean));
  const candidates = runtimes.filter((runtime) => ENROLLABLE[runtime.runtime] && !enrolled.has(normalizeMemoryLeaseBaseUrl(runtime.baseUrl)));
  const move = (index: number, delta: number) => {
    const engines = status.engines;
    const target = engines[index + delta];
    const engine = engines[index];
    if (!engine || !target) return;
    void controller.run(async (api) => {
      // Swap the two ranks; the Orvlet Engine's rank is a broker setting.
      const set = (id: string, rank: number) =>
        id === "orvlet-engine" ? api.updateSettings({ orvletEngineRank: rank }) : api.updateEnrollment({ id, rank });
      await set(engine.id, target.rank === engine.rank ? target.rank + delta : target.rank);
      return set(target.id, engine.rank);
    });
  };
  return (
    <SettingsRow
      label="Engines"
      description="Order sets who keeps the memory when two requests of the same priority alternate. Only engines you enroll take part."
      controlLayout="stacked"
      control={
        <div className="space-y-3" data-testid="memory-leases-engines">
          <ul className="space-y-2">
            {status.engines.map((engine, index) => (
              <li key={engine.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
                <div className="min-w-0">
                  <div className="text-ui-base font-medium text-foreground">
                    {index + 1}. {engine.label}
                    {engine.baseUrl ? <span className="ml-2 font-normal text-foreground-subtle">{engine.baseUrl}</span> : null}
                  </div>
                  <div className="text-ui-sm text-foreground-subtle">
                    Unload: {engine.unloadMethod}; {BOUNDARY[engine.boundary]}
                    {engine.reachable === false ? "; not answering" : ""}
                    {engine.residentModels?.length ? `; holds ${engine.residentModels.join(", ")}` : ""}
                    {engine.startedByOrvlet ? "; started by Orvlet" : ""}
                    {engine.startCommandUnavailableReason ? <p className="text-ui-sm text-foreground-subtle">{engine.startCommandUnavailableReason}</p> : null}
                  </div>
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" size="sm" disabled={controller.busy || index === 0} onClick={() => move(index, -1)} aria-label={`Move ${engine.label} up`}>
                    Up
                  </Button>
                  <Button variant="ghost" size="sm" disabled={controller.busy || index === status.engines.length - 1} onClick={() => move(index, 1)} aria-label={`Move ${engine.label} down`}>
                    Down
                  </Button>
                  {engine.hasStartCommand && !engine.startedByOrvlet ? (
                    <Button variant="outline" size="sm" disabled={controller.busy} onClick={() => void controller.run((api) => api.startEngine(engine.id))}>
                      Start
                    </Button>
                  ) : null}
                  {engine.id !== "orvlet-engine" ? (
                    <Button variant="outline" size="sm" disabled={controller.busy} onClick={() => void controller.run((api) => api.unenroll(engine.id))} data-testid={`memory-leases-remove-${engine.id}`}>
                      Remove
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {candidates.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {candidates.map((runtime) => (
                <Button
                  key={runtime.baseUrl}
                  variant="outline"
                  size="sm"
                  disabled={controller.busy}
                  data-testid={`memory-leases-enroll-${runtime.runtime}`}
                  onClick={() => void controller.run((api) => api.enroll({ label: runtime.name, runtime: ENROLLABLE[runtime.runtime]!, baseUrl: runtime.baseUrl }))}
                >
                  Enroll {runtime.name}
                </Button>
              ))}
            </div>
          ) : null}
          <MemoryLeaseCustomEnrollForm controller={controller} />
        </div>
      }
    />
  );
}

function LeasesRow({ controller, status }: { controller: MemoryLeaseBrokerController; status: MemoryLeaseStatus }) {
  return (
    <SettingsRow
      label="Holders"
      description={status.memory ? `${formatMemoryLeaseBytes(status.memory.availableBytes)} of ${formatMemoryLeaseBytes(status.memory.totalBytes)} available now.` : "Memory has not been measured yet."}
      controlLayout="stacked"
      control={
        <div className="space-y-3" data-testid="memory-leases-holders">
          {status.settlingUntil ? <p className="text-ui-sm text-foreground-subtle">Orvlet restarted: nothing new is granted until {when(status.settlingUntil)} while engines re-attach.</p> : null}
          {status.leases.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No engine holds a lease.</p> : null}
          <ul className="space-y-1">
            {status.leases.map((lease) => (
              <Line key={lease.id} testId="memory-leases-lease">
                <span className="font-medium">{lease.engineLabel}</span> · {lease.priority === "hold" ? "Hold" : lease.model} · {lease.priority} ·{" "}
                {formatMemoryLeaseBytes(lease.sizeBytes)} ({lease.sizeSource === "engine-claim" ? "engine's claim" : lease.sizeSource}) · {lease.state}
                {lease.busy ? " · busy" : ""}
                {lease.contested ? " · contested" : ""}
                {lease.reattached ? " · re-attached" : ""}
                {lease.footprintBytes !== undefined ? ` · footprint ${formatMemoryLeaseBytes(lease.footprintBytes)}` : ""}
                {lease.process ? ` · pid ${lease.process.pid}` : ""}
                {lease.expiresAt ? ` · until ${when(lease.expiresAt)}` : ""}
                {lease.reason ? <span className="block text-foreground-subtle">{lease.reason}</span> : null}
                {lease.priority === "hold" ? (
                  <Button variant="outline" size="sm" className="ml-2" disabled={controller.busy} onClick={() => void controller.run((api) => api.release(lease.id))} data-testid="memory-leases-release">
                    Release
                  </Button>
                ) : null}
              </Line>
            ))}
          </ul>
          {status.waiters.length > 0 ? (
            <div>
              <div className="text-ui-sm font-medium text-foreground">Waiting</div>
              <ul className="space-y-1">
                {status.waiters.map((waiter) => (
                  <Line key={waiter.id} testId="memory-leases-waiter">
                    {waiter.engineLabel} · {waiter.model} · {waiter.priority} · {formatMemoryLeaseBytes(waiter.sizeBytes)}: {waiter.reason}
                  </Line>
                ))}
              </ul>
            </div>
          ) : null}
          <MemoryLeaseHoldForm controller={controller} />
        </div>
      }
    />
  );
}

function UnleasedRow({ status }: { status: MemoryLeaseStatus }) {
  return (
    <SettingsRow
      label="Held without a lease"
      description="Report only: Orvlet never stops these processes. Their memory counts against what can be granted, and a grant made while they exist is marked contested."
      controlLayout="stacked"
      control={
        status.unleased.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">None.</p>
        ) : (
          <ul className="space-y-1" data-testid="memory-leases-unleased">
            {status.unleased.map((holder) => (
              <Line key={holder.pid}>
                {holder.name} (pid {holder.pid}) · {formatMemoryLeaseBytes(holder.footprintBytes)}
                {holder.models?.length ? ` · ${holder.models.join(", ")}` : ""} · since {when(holder.firstSeenAt)}
              </Line>
            ))}
          </ul>
        )
      }
    />
  );
}

function ActivityRow({ status }: { status: MemoryLeaseStatus }) {
  const { counts } = status;
  return (
    <SettingsRow
      label="Activity"
      description={`${counts.handoffs} handoffs, ${counts.drains} drains, ${counts.stuck} stuck, ${counts.refusals} refused, ${counts.unprotected} unprotected, ${counts.signals} signals since Orvlet started. The log stays on this Mac.`}
      controlLayout="stacked"
      control={
        <ol className="max-h-56 space-y-0.5 overflow-auto font-mono text-ui-xs text-foreground-subtle" data-testid="memory-leases-events">
          {[...status.recentEvents].reverse().slice(0, 30).map((event) => (
            <li key={event.seq}>
              #{event.seq} {when(event.at)} {event.type} {event.engineLabel ?? ""} {event.model ?? ""}
              {event.footprintBeforeBytes !== undefined && event.footprintAfterBytes !== undefined
                ? ` ${formatMemoryLeaseBytes(event.footprintBeforeBytes)}→${formatMemoryLeaseBytes(event.footprintAfterBytes)}`
                : ""}
              {event.reason ? ` — ${event.reason}` : ""}
            </li>
          ))}
        </ol>
      }
    />
  );
}

/** Desktop notifications for broker events (row 2699): app settings Main applies to its notifier. */
function NotificationsRows() {
  const { settings, update } = useSettings();
  const enabled = settings?.orvletEngineBrokerNotifications !== false;
  const includeRoutine = settings?.orvletEngineBrokerNotificationsIncludeRoutine === true;
  return (
    <>
      <SwitchRow
        label="Desktop notifications for broker events"
        description="Show a desktop notification when the broker refuses a request, an engine does not free its memory, or a model is loaded outside the broker's control — even when the window is closed."
        checked={enabled}
        testId="memory-leases-notifications"
        onChange={(checked) => void update({ orvletEngineBrokerNotifications: checked })}
      />
      <SwitchRow
        label="Include routine broker events"
        description="Also notify every drain, unload and expired reattach."
        checked={includeRoutine}
        disabled={!enabled}
        testId="memory-leases-notifications-routine"
        onChange={(checked) => void update({ orvletEngineBrokerNotificationsIncludeRoutine: checked })}
      />
    </>
  );
}

export function MemoryLeaseBrokerGroup({ runtimes }: { runtimes: readonly LocalRuntimeStatus[] }) {
  const controller = useMemoryLeaseBroker();
  const [open, setOpen] = useState(false);
  if (!controller) return null;
  const { status } = controller;
  return (
    <SettingsSubsection
      title="Memory leases"
      description="Lets the Orvlet Engine and the local engines you enroll take turns in this Mac's memory. A request at an equal or higher priority asks the holder to unload through its own API, and the next model loads only after the memory is measured free. Nothing is enrolled automatically."
    >
      {controller.error ? (
        <p role="alert" className="px-4 py-2 text-ui-base text-destructive">
          {controller.error}
        </p>
      ) : null}
      {!status ? (
        <p className="px-4 py-3 text-ui-sm text-foreground-subtle">Reading the broker…</p>
      ) : (
        <>
          <EnginesRow controller={controller} status={status} runtimes={runtimes} />
          <LeasesRow controller={controller} status={status} />
          <UnleasedRow status={status} />
          <ActivityRow status={status} />
          <NotificationsRows />
          <SettingsRow
            label="Broker settings"
            description={status.measurementNote}
            control={
              <Button variant="outline" size="sm" onClick={() => setOpen(!open)} data-testid="memory-leases-settings-toggle">
                {open ? "Hide" : "Edit"}
              </Button>
            }
            {...(open ? { detail: <MemoryLeaseSettingsForm controller={controller} settings={status.settings} /> } : {})}
          />
        </>
      )}
    </SettingsSubsection>
  );
}
