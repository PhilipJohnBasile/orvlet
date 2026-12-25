// Header actions bar for project environments (specs/project-environments.md, "Interface").
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Server, ShieldAlert, TriangleAlert } from "lucide-react";
import type { ProjectEnvironmentAction } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { ENVIRONMENT_ACTION_ICONS } from "@/environments/environmentActionIcons.js";
import { EnvironmentPanel } from "@/environments/EnvironmentPanel.js";
import { EnvironmentTrustDialog } from "@/environments/EnvironmentTrustDialog.js";
import { useProjectEnvironment } from "@/environments/useProjectEnvironment.js";
import { addRunProjectActionListener } from "@/environments/runProjectActionEvents.js";
import { isEditableShortcutEventTarget } from "@/shortcuts/bindings.js";
import {
  ENVIRONMENT_HEADER_COLLAPSE,
  environmentShortcutLabel,
  FOLDER_UNTRUSTED_REASON,
  isPanelAnchorVisible,
  resolveEnvironmentShortcutSlot,
} from "@/environments/environmentUiModel.js";

const MAX_HEADER_ACTIONS = 6;

export function EnvironmentHeaderBar({
  workspaceAbsPath,
  workspaceIdentity,
  taskId,
  remoteSessionId,
  disabledReason,
  className,
}: {
  workspaceAbsPath: string | null | undefined;
  workspaceIdentity?: string | null;
  taskId?: string | null;
  remoteSessionId?: string;
  disabledReason?: string;
  className?: string;
}) {
  const controller = useProjectEnvironment({ workspacePath: workspaceAbsPath, workspaceIdentity });
  const { available, state, runs, ref, perform, refresh, refreshCandidates } = controller;
  // The Host refuses file-declared commands in an untrusted folder; say so instead of failing.
  const blockedReason =
    disabledReason ?? (state?.folderTrusted === false ? FOLDER_UNTRUSTED_REASON : undefined);
  const [panelOpen, setPanelOpen] = useState(false);
  const [trustOpen, setTrustOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const panelTriggerRef = useRef<HTMLButtonElement>(null);
  const definition = state?.file.status === "ok" ? state.file.definition : null;
  const trusted = state?.trust === "trusted";
  const actions = trusted && definition ? definition.actions.slice(0, MAX_HEADER_ACTIONS) : [];

  const runAction = useCallback(
    (action: ProjectEnvironmentAction) => {
      if (!ref) return;
      if (blockedReason) {
        // Buttons are disabled with this reason; a keyboard shortcut reports it instead.
        toast(blockedReason, { variant: "warning", dedupeKey: "environments:blocked" });
        return;
      }
      void perform(`Run ${action.name}`, async (service) => {
        await service.runAction({ ...ref, actionId: action.id, ...(taskId ? { taskId } : {}), ...(remoteSessionId ? { remoteSessionId } : {}) });
        setPanelOpen(true);
      });
    },
    [blockedReason, perform, ref, taskId, remoteSessionId],
  );

  useEffect(() => {
    if (!trusted || !definition) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const slot = resolveEnvironmentShortcutSlot(event);
      if (slot === null || isEditableShortcutEventTarget(event.target)) return;
      const action = definition.actions.find((entry) => entry.shortcut === slot);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      runAction(action);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [definition, runAction, trusted]);

  // Row 3194: a keyboard rule `script.<id>.run` runs the action with that id, through the same trust and approval path.
  useEffect(() => {
    if (!trusted || !definition) return;
    return addRunProjectActionListener((actionId) => {
      const action = definition.actions.find((entry) => entry.id === actionId);
      if (!action) return false;
      runAction(action);
      return true;
    });
  }, [definition, runAction, trusted]);

  useEffect(() => {
    // Detection only reads files; it decides whether a project without an environment file
    // still gets the dev-server button.
    if (available) void refreshCandidates();
  }, [available, refreshCandidates]);

  useEffect(() => {
    if (panelOpen) {
      void refresh();
      void refreshCandidates();
    }
  }, [panelOpen, refresh, refreshCandidates]);

  useEffect(() => {
    // The panel is anchored to its trigger. If the trigger loses its box while the panel is open
    // (hidden by a layout change or unmounted), close the panel instead of letting it float at the
    // window's top-left corner.
    if (!panelOpen) return;
    const trigger = panelTriggerRef.current;
    const closeIfDetached = () => {
      if (!isPanelAnchorVisible(panelTriggerRef.current)) setPanelOpen(false);
    };
    closeIfDetached();
    if (!trigger || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(closeIfDetached);
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [panelOpen]);

  if (!available || !state) return null;
  if (state.file.status === "missing" && !controller.candidates?.length && runs.length === 0) {
    return null;
  }

  const needsReview = state.file.status === "ok" && !trusted;
  const invalid = state.file.status === "invalid";
  const anyServerRunning = runs.some((run) => run.kind === "server" && run.status === "running");

  return (
    <div className={cn("flex items-center gap-0.5", className)} data-testid="environment-header-bar">
      {/* Actions and review collapse into the panel at narrow header widths; the trigger stays. */}
      {actions.map((action) => {
        const Icon = ENVIRONMENT_ACTION_ICONS[action.icon ?? "run"];
        const running = runs.some(
          (run) => run.kind === "action" && run.targetId === action.id && run.status === "running",
        );
        return (
          <ControlHintTooltip
            key={action.id}
            title={blockedReason ?? action.name}
            side="bottom"
            shortcut={action.shortcut ? environmentShortcutLabel(action.shortcut) : undefined}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              aria-label={action.name}
              data-testid={`environment-action-${action.id}`}
              disabled={Boolean(blockedReason)}
              className={cn(
                "text-foreground hover:bg-hover [app-region:no-drag]",
                ENVIRONMENT_HEADER_COLLAPSE.inlineControls,
              )}
              onClick={() => runAction(action)}
            >
              {running ? <Loader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}
            </Button>
          </ControlHintTooltip>
        );
      })}
      {needsReview ? (
        <ControlHintTooltip
          title={
            state.trust === "changed"
              ? "The environment file changed. Review and enable it again."
              : "Review and enable this project's environment"
          }
          side="bottom"
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            aria-label="Review environment"
            data-testid="environment-review-button"
            className={cn(
              "text-warning hover:bg-hover [app-region:no-drag]",
              ENVIRONMENT_HEADER_COLLAPSE.inlineControls,
            )}
            onClick={() => setTrustOpen(true)}
          >
            <ShieldAlert className="size-4" />
          </Button>
        </ControlHintTooltip>
      ) : null}
      <Popover open={panelOpen} onOpenChange={setPanelOpen}>
        <ControlHintTooltip
          title={
            invalid && state.file.status === "invalid"
              ? `Environment file problem: ${state.file.issues[0] ?? ""}`
              : "Environment and dev servers"
          }
          side="bottom"
        >
          <PopoverTrigger asChild>
            <Button
              ref={panelTriggerRef}
              type="button"
              variant="ghost"
              size="icon-md"
              aria-label="Environment and dev servers"
              data-testid="environment-panel-button"
              className={cn(
                "relative text-foreground hover:bg-hover [app-region:no-drag]",
                ENVIRONMENT_HEADER_COLLAPSE.panelTrigger,
                panelOpen && "!bg-selected",
              )}
            >
              {invalid ? <TriangleAlert className="size-4 text-warning" /> : <Server className="size-4" />}
              {anyServerRunning ? (
                <span className="absolute top-1 right-1 size-1.5 rounded-full bg-green-500" />
              ) : null}
            </Button>
          </PopoverTrigger>
        </ControlHintTooltip>
        <PopoverContent align="end" className="w-[460px] max-w-[calc(100vw-24px)]">
          {invalid && state.file.status === "invalid" ? (
            <div className="rounded-md border border-border px-2 py-1.5 text-ui-sm text-foreground-subtle">
              {state.file.issues.slice(0, 4).map((issue) => (
                <div key={issue}>{issue}</div>
              ))}
            </div>
          ) : null}
          <EnvironmentPanel
            controller={controller}
            disabledReason={blockedReason}
            onRunAction={runAction}
            onReview={
              needsReview
                ? () => {
                    setPanelOpen(false);
                    setTrustOpen(true);
                  }
                : undefined
            }
          />
        </PopoverContent>
      </Popover>
      <EnvironmentTrustDialog
        open={trustOpen}
        state={state}
        busy={enabling}
        onOpenChange={setTrustOpen}
        onEnable={(contentHash) => {
          if (!ref) return;
          setEnabling(true);
          void perform("Enable environment", async (service) => {
            await service.enableProjectEnvironment({ ...ref, contentHash });
            setTrustOpen(false);
          }).finally(() => {
            setEnabling(false);
            void refresh();
          });
        }}
      />
    </div>
  );
}
