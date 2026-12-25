/**
 * Settings → Local models → Managed engines (specs/in-app-inference-engine-lifecycle-row-3249.md):
 * active-engine routing, release-channel resolution, install/update preview, rollback, removal,
 * and on-demand health/version inspection. Main owns everything; this component reads status and sends commands.
 */
import { useState } from "react";
import { Loader2Icon, PlayIcon, SquareIcon } from "lucide-react";
import {
  shortCommit,
  type ManagedEngineActiveTarget,
  type ManagedEngineHealthState,
  type ManagedEngineRevision,
  type ManagedEngineStatus,
} from "@orvlet/shared/managed-engine-installs";
import { normalizeMemoryLeaseBaseUrl } from "@orvlet/shared/memory-lease-broker";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { ManagedEngineComparators } from "./ManagedEngineComparators.js";
import { ManagedEngineFailure, ManagedEngineProgress } from "./ManagedEngineDetails.js";
import { ManagedEnginePreviewDialog } from "./ManagedEnginePreviewDialog.js";
import { ManagedEngineRemoveButton } from "./ManagedEngineRemoveButton.js";
import { ManagedEngineUpdates, resolveManagedEngineRelease } from "./ManagedEngineUpdates.js";
import { ManagedEngineWebUiButton } from "./ManagedEngineWebUiButton.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";
import { useMemoryLeaseBroker, type MemoryLeaseBrokerController } from "./useMemoryLeaseBroker.js";

function revisionLabel(revision: { tag: string; revision?: string; commit?: string }): string {
  const commit = revision.commit ?? revision.revision ?? "";
  return `${revision.tag} (${shortCommit(commit)})`;
}

function healthTone(state: ManagedEngineHealthState): "green" | "amber" | "red" | "muted" {
  if (state === "healthy") return "green";
  if (state === "degraded" || state === "removal-pending") return "amber";
  if (state === "corrupted" || state === "ownership-mismatch" || state === "unreachable") return "red";
  return "muted";
}

function EngineRow({
  controller,
  engine,
  active,
  leases,
  onPreview,
}: {
  controller: ManagedEnginesController;
  engine: ManagedEngineStatus;
  active: boolean;
  leases: MemoryLeaseBrokerController | null;
  onPreview: (revision: ManagedEngineRevision) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (command: Parameters<ManagedEnginesController["run"]>[0]) => {
    setBusy(true);
    setError(null);
    try {
      await controller.run(command);
    } catch (reason) {
      setError(plainManagedEngineError(reason));
    } finally {
      setBusy(false);
    }
  };
  const resolveLatest = () =>
    void act(async (api) => {
      const next = await resolveManagedEngineRelease(api, engine.engine);
      onPreview(next.revision);
      return next.status;
    });
  const server = engine.server;
  const operation = engine.operation;
  const running = server.state === "running" || server.state === "starting" || server.state === "stopping";
  const unsupported = engine.compatibility?.state === "unsupported";
  const disabled = busy || operation !== undefined || engine.enrolledLaunchActive === true;
  const enrolled = leases?.status?.engines.find(
    (entry) => entry.baseUrl && entry.baseUrl === normalizeMemoryLeaseBaseUrl(server.baseUrl),
  );
  const enroll = () => {
    if (!leases || !engine.startCommand) return;
    const startCommand = [...engine.startCommand];
    void leases.run((api) =>
      enrolled
        ? api.updateEnrollment({ id: enrolled.id, startCommand })
        : api.enroll({
            label: `${engine.name} (managed by Orvlet)`,
            runtime: "llama.cpp",
            baseUrl: server.baseUrl,
            unloadMethod: "none",
            startCommand,
          }),
    );
  };
  const tone = server.state === "running" ? "green" : server.state === "failed" ? "red" : "muted";
  return (
    <div className="space-y-2 border-t border-border px-4 py-3 first:border-t-0" data-testid={`managed-engine-${engine.engine}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-ui-base font-medium text-foreground">
            <StatusDot tone={tone} />
            {engine.name}
            {engine.current ? <span className="font-normal text-foreground-subtle">{revisionLabel(engine.current)}</span> : null}
            {active ? (
              <Badge variant="secondary" data-testid={`managed-engine-active-badge-${engine.engine}`}>
                Active
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-ui-sm text-foreground-subtle">{engine.description}</p>
          <p className="mt-0.5 text-ui-sm text-foreground-subtle" data-testid={`managed-engine-state-${engine.engine}`}>
            {engine.removalPending
              ? "Removal incomplete · retry Remove"
              : engine.enrolledLaunchActive
                ? "Memory-lease launch starting or running · stop its process before removal"
                : engine.current
                  ? `${server.state === "running" ? "Running" : server.state === "starting" ? "Starting" : server.state === "stopping" ? "Stopping" : "Installed, stopped"} · ${server.baseUrl}`
                  : "Not installed"}
            {engine.previous && !engine.removalPending ? ` · previous build ${revisionLabel(engine.previous)} kept` : ""}
          </p>
          {engine.current ? (
            <p className="mt-0.5 break-all font-mono text-ui-xs text-foreground-subtle">
              sha256 {engine.current.executableSha256}
            </p>
          ) : null}
          {engine.needsModel && engine.current ? (
            <p className="mt-0.5 break-all text-ui-sm text-foreground-subtle">
              Model: {engine.modelPath ? <span className="font-mono">{engine.modelPath}</span> : "none chosen"}
            </p>
          ) : null}
          {engine.compatibility ? (
            <p className="mt-0.5 text-ui-sm text-foreground-subtle" data-testid={`managed-engine-compatibility-${engine.engine}`}>
              {engine.compatibility.state === "unsupported" ? "Unsupported: " : "Compatibility: "}
              {engine.compatibility.reason}
            </p>
          ) : null}
          {engine.license ? (
            <p className="mt-0.5 text-ui-sm text-foreground-subtle" data-testid={`managed-engine-license-${engine.engine}`}>
              License: {engine.license.id}. {engine.license.notice}
            </p>
          ) : null}
          {engine.health ? (
            <p
              className="mt-0.5 flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle"
              data-testid={`managed-engine-health-status-${engine.engine}`}
            >
              <StatusDot tone={healthTone(engine.health.state)} />
              <span>Health: {engine.health.detail}</span>
              {engine.health.runningVersion ? <span className="font-mono text-ui-xs">v{engine.health.runningVersion}</span> : null}
            </p>
          ) : null}
          <ManagedEngineProgress engine={engine} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!engine.current ? (
            <Button type="button" size="sm" disabled={disabled} data-testid={`managed-engine-install-${engine.engine}`} onClick={resolveLatest}>
              Install latest release…
            </Button>
          ) : null}
          {engine.updateAvailable ? (
            <Button type="button" variant="outline" size="sm" disabled={disabled} data-testid={`managed-engine-update-${engine.engine}`} onClick={resolveLatest}>
              Check selected release…
            </Button>
          ) : null}
          {engine.previous ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || engine.removalPending}
              data-testid={`managed-engine-rollback-${engine.engine}`}
              onClick={() => void act((api) => api.rollback({ engine: engine.engine }))}
            >
              Roll back to {engine.previous.tag}
            </Button>
          ) : null}
          {engine.current && engine.needsModel ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || running || engine.removalPending}
              data-testid={`managed-engine-model-${engine.engine}`}
              onClick={() => void act((api) => api.chooseModel({ engine: engine.engine }))}
            >
              Choose model…
            </Button>
          ) : null}
          {engine.current && !running && !engine.removalPending ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || unsupported || (engine.needsModel && !engine.modelPath)}
              data-testid={`managed-engine-start-${engine.engine}`}
              onClick={() => void act((api) => api.start({ engine: engine.engine }))}
            >
              <PlayIcon data-icon="inline-start" aria-hidden="true" />
              Start
            </Button>
          ) : null}
          {running ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || server.state === "stopping"}
              data-testid={`managed-engine-stop-${engine.engine}`}
              onClick={() => void act((api) => api.stop({ engine: engine.engine }))}
            >
              {server.state === "starting" || server.state === "stopping" ? (
                <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
              ) : (
                <SquareIcon data-icon="inline-start" aria-hidden="true" />
              )}
              Stop
            </Button>
          ) : null}
          {engine.current && controller.api.inspectHealth ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              data-testid={`managed-engine-health-${engine.engine}`}
              onClick={() =>
                void act(async (api) => {
                  await api.inspectHealth!({ engine: engine.engine });
                  return api.getStatus();
                })
              }
            >
              Check health
            </Button>
          ) : null}
          <ManagedEngineRemoveButton controller={controller} engine={engine} disabled={disabled} />
          <ManagedEngineWebUiButton controller={controller} engine={engine} onError={setError} />
          {operation && operation.kind !== "remove" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={`managed-engine-cancel-${engine.engine}`}
              onClick={() => void act((api) => api.cancel({ engine: engine.engine }))}
            >
              Cancel
            </Button>
          ) : null}
          {leases && engine.engine === "llama.cpp" && engine.startCommand && !enrolled?.hasStartCommand ? (
            <Button type="button" variant="outline" size="sm" disabled={leases.busy} data-testid={`managed-engine-enroll-${engine.engine}`} onClick={enroll}>
              {enrolled ? "Give memory leases its start command" : "Enroll for memory leases"}
            </Button>
          ) : null}
        </div>
      </div>
      {enrolled?.hasStartCommand ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid={`managed-engine-enrolled-${engine.engine}`}>
          {engine.current && !engine.removalPending
            ? "Enrolled for memory leases with this build's start command; the broker may stop only a server it started itself."
            : "Memory-lease enrollment is retained. Update its saved start command after reinstalling the engine."}
        </p>
      ) : null}
      {leases?.error ? <p role="alert" className="text-ui-sm text-destructive">{leases.error}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      <ManagedEngineFailure controller={controller} engine={engine} />
    </div>
  );
}

export function ManagedEnginesGroup({ controller }: { controller: ManagedEnginesController | null }) {
  const [previewing, setPreviewing] = useState<{ engine: ManagedEngineStatus; revision: ManagedEngineRevision } | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingError, setRoutingError] = useState<string | null>(null);
  const leases = useMemoryLeaseBroker();
  if (!controller?.status) return null;
  const activeEngine: ManagedEngineActiveTarget = controller.status.activeEngine ?? "orvlet-engine";
  const routableEngines = controller.status.engines.filter((entry) => entry.current && !entry.removalPending);
  const selectActive = async (value: string) => {
    if (!controller.api.setActive) return;
    setRoutingBusy(true);
    setRoutingError(null);
    try {
      await controller.run((api) => api.setActive!({ engine: value as ManagedEngineActiveTarget }));
    } catch (reason) {
      setRoutingError(plainManagedEngineError(reason));
    } finally {
      setRoutingBusy(false);
    }
  };
  return (
    <section className="space-y-3" data-testid="managed-engines">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Managed engines</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Engines Orvlet installs and manages from reviewed upstream revisions. Choose a release channel before checking for updates. Nothing is downloaded, updated or started
          until you ask, and external installs change only through their existing owner after preview and confirmation.
        </p>
      </div>
      {controller.api.setActive ? (
        <SettingsGroupCard>
          <SettingsRow
            label="Preferred local engine"
            description="Save an engine preference for this device. Tasks keep using the provider selected in chat."
            control={
              <Select value={activeEngine} disabled={routingBusy} onValueChange={(value) => void selectActive(value)}>
                <SelectTrigger aria-label="Preferred local engine" data-testid="managed-engine-active-select" className="w-64 justify-between">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="orvlet-engine">Orvlet Engine (bundled)</SelectItem>
                  {routableEngines.map((entry) => (
                    <SelectItem key={entry.engine} value={entry.engine}>
                      {entry.name} ({entry.current!.tag})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
            detail={routingError ? <p role="alert" className="text-ui-sm text-destructive">{routingError}</p> : undefined}
          />
        </SettingsGroupCard>
      ) : null}
      <ManagedEngineUpdates controller={controller} onPreview={(engine, revision) => setPreviewing({ engine, revision })} />
      <SettingsGroupCard>
        {controller.status.engines.map((engine) => (
          <EngineRow
            key={engine.engine}
            controller={controller}
            engine={engine}
            active={activeEngine === engine.engine}
            leases={leases}
            onPreview={(revision) => setPreviewing({ engine, revision })}
          />
        ))}
      </SettingsGroupCard>
      <ManagedEngineComparators entries={controller.status.reviewedComparators ?? []} />
      {previewing ? (
        <ManagedEnginePreviewDialog
          controller={controller}
          engine={previewing.engine}
          revision={previewing.revision}
          onClose={() => setPreviewing(null)}
        />
      ) : null}
    </section>
  );
}

/** Not running → llama.cpp: Start for an installed managed build. */
export function ManagedLlamaCppStart({
  controller,
  onError,
}: {
  controller: ManagedEnginesController | null;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const engine = controller?.status?.engines.find((entry) => entry.engine === "llama.cpp");
  if (!controller || !engine?.current || engine.removalPending || engine.enrolledLaunchActive || engine.server.state === "running") {
    return null;
  }
  const start = async () => {
    setBusy(true);
    try {
      await controller.run((api) => api.start({ engine: "llama.cpp" }));
    } catch (reason) {
      onError(`Could not start Orvlet's llama.cpp: ${plainManagedEngineError(reason)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2" data-testid="managed-llama-cpp-start">
      <p className="text-ui-sm text-foreground-subtle">
        Orvlet&apos;s managed llama.cpp {revisionLabel(engine.current)} is installed and stopped.
        {engine.modelPath ? "" : " Choose a model under Managed engines first."}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-1.5"
        disabled={busy || !engine.modelPath || engine.server.state === "starting" || engine.operation !== undefined}
        data-testid="managed-llama-cpp-start-button"
        onClick={() => void start()}
      >
        {busy ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : <PlayIcon data-icon="inline-start" aria-hidden="true" />}
        Start
      </Button>
    </div>
  );
}
