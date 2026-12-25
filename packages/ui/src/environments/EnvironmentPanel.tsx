// Dev-server and run-output panel shown from the header Environment button
// (specs/project-environments.md, "Interface").
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  Laptop,
  Monitor,
  Play,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Smartphone,
  Square,
  Tablet,
  Trash2,
  X,
} from "lucide-react";
import {
  DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  DEV_SERVER_VIEWPORT_PRESETS,
  type DevServerCandidate,
  type DevServerViewportPreset,
  type EnvironmentRunSnapshot,
  type ProjectEnvironmentAction,
} from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useEnvironmentBrowserBridgeStore } from "@/environments/environmentBrowserBridge.js";
import {
  EnvironmentActionsSection,
  PreviewColorSchemeRow,
} from "@/environments/EnvironmentPanelSections.js";
import {
  EnvironmentFailureNotice,
  FolderTrustBanner,
} from "@/environments/EnvironmentPanelNotices.js";
import { EnvironmentSetupAssistant } from "@/environments/EnvironmentSetupAssistant.js";
import { FOLDER_UNTRUSTED_REASON } from "@/environments/environmentUiModel.js";
import {
  useEnvironmentRunOutput,
  type ProjectEnvironmentController,
} from "@/environments/useProjectEnvironment.js";

const STATUS_CLASS: Record<EnvironmentRunSnapshot["status"], string> = {
  running: "bg-green-500",
  succeeded: "bg-foreground-subtle",
  failed: "bg-red-500",
  cancelled: "bg-yellow-500",
};

const STATUS_LABEL: Record<EnvironmentRunSnapshot["status"], string> = {
  running: "Running",
  succeeded: "Finished",
  failed: "Failed",
  cancelled: "Stopped",
};

const VIEWPORT_OPTIONS: Array<{ id: DevServerViewportPreset; label: string; icon: typeof Monitor }> = [
  { id: "desktop", label: "Desktop", icon: Monitor },
  { id: "tablet", label: "Tablet", icon: Tablet },
  { id: "phone", label: "Phone", icon: Smartphone },
];

// oxlint-disable-next-line no-control-regex -- strips terminal color codes from command output.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;

function RunStatusDot({ status }: { status: EnvironmentRunSnapshot["status"] }) {
  return (
    <span
      aria-label={STATUS_LABEL[status]}
      className={cn("inline-block size-2 shrink-0 rounded-full", STATUS_CLASS[status])}
    />
  );
}

function DevServerRow({
  candidate,
  run,
  controller,
  onOpen,
  onSelectRun,
}: {
  candidate: DevServerCandidate;
  run: EnvironmentRunSnapshot | undefined;
  controller: ProjectEnvironmentController;
  onOpen: (url: string) => void;
  onSelectRun: (runId: string) => void;
}) {
  const { ref, perform } = controller;
  const running = run?.status === "running";
  const folderUntrusted = controller.state?.folderTrusted === false;
  const needsTrust =
    candidate.source === "environment" && (controller.state?.trust !== "trusted" || folderUntrusted);
  const blockedReason = folderUntrusted
    ? FOLDER_UNTRUSTED_REASON
    : "Enable this project's environment first";
  return (
    <div className="flex min-w-0 items-center gap-2 py-1.5" data-testid="environment-dev-server-row">
      {run ? <RunStatusDot status={run.status} /> : <span className="size-2 shrink-0" />}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5 text-ui-base text-foreground">
          <span className="truncate">{candidate.name}</span>
          {candidate.framework ? (
            <span className="shrink-0 text-ui-sm text-foreground-subtle">{candidate.framework}</span>
          ) : null}
        </div>
        <div className="truncate font-mono text-ui-sm text-foreground-subtle" title={candidate.command}>
          {running && run?.url ? run.url : candidate.command}
        </div>
      </div>
      {running ? (
        <>
          {run?.url ? (
            <Button size="icon-sm" variant="ghost" aria-label="Open in browser" title="Open in browser" onClick={() => onOpen(run.url!)}>
              <ExternalLink className="size-4" />
            </Button>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Restart"
            title="Restart"
            onClick={() =>
              void perform("Restart dev server", async (service) => {
                const next = await service.restartDevServer({ ...ref!, candidateId: candidate.id });
                onSelectRun(next.runId);
              })
            }
          >
            <RotateCw className="size-4" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Stop"
            title="Stop"
            onClick={() => void perform("Stop dev server", (service) => service.cancelRun({ runId: run!.runId }))}
          >
            <Square className="size-4" />
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={needsTrust}
          title={needsTrust ? blockedReason : `Run: ${candidate.command}`}
          data-testid="environment-dev-server-start"
          onClick={() =>
            void perform("Start dev server", async (service) => {
              const next = await service.startDevServer({ ...ref!, candidateId: candidate.id });
              onSelectRun(next.runId);
            })
          }
        >
          <Play className="size-3.5" />
          Start
        </Button>
      )}
    </div>
  );
}

function RunOutputView({ controller, runId }: { controller: ProjectEnvironmentController; runId: string }) {
  const output = useEnvironmentRunOutput(controller.service, runId);
  const containerRef = useRef<HTMLPreElement | null>(null);
  const text = useMemo(() => output.text.replace(ANSI_PATTERN, ""), [output.text]);
  useEffect(() => {
    const element = containerRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={containerRef}
      data-testid="environment-run-output"
      className="h-48 min-w-0 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground"
    >
      {output.truncated ? "[Earlier output was dropped]\n" : ""}
      {text || "No output yet."}
    </pre>
  );
}

export function EnvironmentPanel({
  controller,
  disabledReason,
  onRunAction,
  onReview,
}: {
  controller: ProjectEnvironmentController;
  disabledReason?: string;
  /** Runs an action; the header bar owns the command so both entry points behave the same. */
  onRunAction?: (action: ProjectEnvironmentAction) => void;
  /** Opens the trust review; present while the file needs to be (re-)enabled. */
  onReview?: () => void;
}) {
  const { runs, candidates, state, ref, perform, workspaceKey } = controller;
  const { update } = useSettings();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<DevServerViewportPreset>("desktop");
  const selectedRun = runs.find((run) => run.runId === selectedRunId) ?? runs[0] ?? null;
  const definition = state?.file.status === "ok" ? state.file.definition : null;
  const folderUntrusted = state?.folderTrusted === false;
  const trusted = state?.trust === "trusted";

  const serverRuns = new Map<string, EnvironmentRunSnapshot>();
  for (const run of runs) {
    if (run.kind === "server" && !serverRuns.has(run.targetId)) serverRuns.set(run.targetId, run);
  }

  const openPreview = async (url: string) => {
    if (!workspaceKey) return;
    const size = DEV_SERVER_VIEWPORT_PRESETS[viewport];
    // The new browser tab reads the remembered display preference when it mounts.
    await update({
      embeddedBrowserViewportPreference: size
        ? { mode: "responsive", viewport: { ...size }, zoom: "fit" }
        : { ...DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE, mode: "normal" },
    }).catch(() => undefined);
    useEnvironmentBrowserBridgeStore.getState().requestOpen(workspaceKey, url);
  };

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="environment-panel">
      {folderUntrusted ? <FolderTrustBanner controller={controller} /> : null}
      <EnvironmentFailureNotice controller={controller} />
      {onReview ? (
        <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
            <ShieldAlert className="size-4 shrink-0 text-warning" />
            <span className="min-w-0">
              {state?.trust === "changed"
                ? "The environment file changed. Review and enable it again."
                : "This project's environment is not enabled."}
            </span>
          </div>
          <Button
            size="sm"
            variant="outline"
            data-testid="environment-panel-review"
            onClick={onReview}
          >
            Review and enable
          </Button>
        </div>
      ) : null}
      {trusted && definition && definition.actions.length > 0 && onRunAction ? (
        <EnvironmentActionsSection
          actions={definition.actions}
          runs={runs}
          disabledReason={disabledReason ?? (folderUntrusted ? FOLDER_UNTRUSTED_REASON : undefined)}
          onRunAction={onRunAction}
        />
      ) : null}
      <section className="min-w-0">
        <div className="mb-1 flex items-center justify-between gap-2">
          <div className="text-ui-sm font-medium text-foreground-subtle">Dev servers</div>
          <div className="flex items-center gap-0.5">
            {VIEWPORT_OPTIONS.map((option) => (
              <Button
                key={option.id}
                size="icon-sm"
                variant="ghost"
                aria-label={`Preview as ${option.label}`}
                title={`Preview as ${option.label}`}
                aria-pressed={viewport === option.id}
                className={cn(viewport === option.id && "!bg-selected")}
                onClick={() => setViewport(option.id)}
              >
                <option.icon className="size-4" />
              </Button>
            ))}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Detect dev servers again"
              title="Detect dev servers again"
              onClick={() => void controller.refreshCandidates()}
            >
              <RefreshCw className="size-4" />
            </Button>
          </div>
        </div>
        {candidates === null ? (
          <div className="text-ui-sm text-foreground-subtle">Looking for dev servers...</div>
        ) : candidates.length === 0 ? (
          <div className="text-ui-sm text-foreground-subtle">
            No dev server found. Add a [[servers]] entry to .orvlet/environment.toml.
          </div>
        ) : (
          candidates.map((candidate) => (
            <DevServerRow
              key={candidate.id}
              candidate={candidate}
              run={serverRuns.get(candidate.id)}
              controller={controller}
              onOpen={(url) => void openPreview(url)}
              onSelectRun={setSelectedRunId}
            />
          ))
        )}
        {workspaceKey ? <PreviewColorSchemeRow workspaceKey={workspaceKey} /> : null}
      </section>

      <EnvironmentSetupAssistant controller={controller} />

      <section className="min-w-0">
        <div className="mb-1 flex items-center justify-between gap-2">
          <div className="text-ui-sm font-medium text-foreground-subtle">Runs</div>
          <div className="flex items-center gap-1">
            {definition?.setup && trusted && !folderUntrusted ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void perform("Run setup", async (service) => {
                    const run = await service.runSetup(ref!);
                    setSelectedRunId(run.runId);
                  })
                }
              >
                <Laptop className="size-3.5" />
                Run setup
              </Button>
            ) : null}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Clear finished runs"
              title="Clear finished runs"
              disabled={!runs.some((run) => run.status !== "running")}
              onClick={() =>
                void perform("Clear runs", async (service) => {
                  await service.clearFinishedRuns(ref!);
                  await controller.refresh();
                })
              }
            >
              <Trash2 className="size-4" />
            </Button>
          </div>
        </div>
        {runs.length === 0 ? (
          <div className="text-ui-sm text-foreground-subtle">Nothing has run in this project yet.</div>
        ) : (
          <div className="max-h-32 min-w-0 overflow-y-auto">
            {runs.map((run) => (
              <div
                key={run.runId}
                role="button"
                tabIndex={0}
                data-testid="environment-run-row"
                onClick={() => setSelectedRunId(run.runId)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") setSelectedRunId(run.runId);
                }}
                className={cn(
                  "flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-ui-base hover:bg-hover",
                  selectedRun?.runId === run.runId && "bg-selected",
                )}
              >
                <RunStatusDot status={run.status} />
                <span className="min-w-0 flex-1 truncate">{run.name}</span>
                <span className="shrink-0 text-ui-sm text-foreground-subtle">
                  {run.status === "failed" && run.exitCode !== null
                    ? `Exit ${run.exitCode}`
                    : STATUS_LABEL[run.status]}
                </span>
                {run.status === "running" ? (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Cancel ${run.name}`}
                    title="Cancel"
                    onClick={(event) => {
                      event.stopPropagation();
                      void perform("Cancel run", (service) => service.cancelRun({ runId: run.runId }));
                    }}
                  >
                    <X className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {selectedRun ? (
        <section className="min-w-0">
          <div className="mb-1 truncate text-ui-sm text-foreground-subtle" title={selectedRun.command}>
            {/* The Host writes `$ <command>` as the output's first line; it is not repeated here. */}
            {selectedRun.error ? `${selectedRun.name}: ${selectedRun.error}` : selectedRun.name}
          </div>
          <RunOutputView controller={controller} runId={selectedRun.runId} />
        </section>
      ) : null}
    </div>
  );
}
