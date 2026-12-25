// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Compact desktop WorkspaceHeader council slot rendering PowerAndFleetStatusPill (#3406, #3391),
 * TerminalFidelityBadge (#3394), and an accessible disclosure toggle for WorkbenchCouncilDrawer
 * backed by useWorkbenchCouncilController (specs/council-r5-track1-localhost-and-shell-wiring.md).
 *
 * Strictly browser-safe: imports only React, UI primitives, icons, and workbench-council hooks/views.
 */
import { ChevronDown, ChevronUp, UsersRound } from "lucide-react";
import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import { cn } from "../components/lib/utils.js";
import { visibleCouncilMenu } from "../WorkspaceHeaderSections/visibleCouncilMenu.js";
import { useRegisterHeaderMoreEntries } from "../WorkspaceHeaderSections/headerMoreEntriesContext.js";
import { Button } from "../components/ui/button.js";
import {
  WorkbenchCouncilControllerProvider,
  useWorkbenchCouncilController,
  type UseWorkbenchCouncilControllerOptions,
  type WorkbenchCouncilController,
} from "./useWorkbenchCouncilController.js";
import { useCouncilSessionTelemetryFeed } from "./useCouncilSessionTelemetryFeed.js";
import {
  PowerAndFleetStatusPill,
  TerminalFidelityBadge,
  WorkbenchCouncilDrawer,
} from "./WorkbenchCouncilDrawerAndBadges.js";

export interface WorkspaceCouncilHeaderSlotChromeProps {
  /** Drawer heading title (sentence-case English). Defaults to "Workbench council". */
  readonly title?: string;
  /** Compact toggle button label (sentence-case English). Defaults to "Council". */
  readonly toggleLabel?: string;
  /** Hide the inline PowerAndFleetStatusPill when extra-compact header density is needed. */
  readonly hidePowerPill?: boolean;
  /** Hide the inline TerminalFidelityBadge when extra-compact header density is needed. */
  readonly hideFidelityBadge?: boolean;
  /** Optional callback notified whenever the drawer open state changes. */
  readonly onOpenChange?: (open: boolean) => void;
  /** Extra classes applied to the inline header strip container. */
  readonly className?: string;
  /** Extra classes applied to the open drawer overlay container. */
  readonly drawerClassName?: string;
}

export type WorkspaceCouncilHeaderSlotProps =
  | (WorkspaceCouncilHeaderSlotChromeProps & {
      readonly controller: WorkbenchCouncilController;
    })
  | (WorkspaceCouncilHeaderSlotChromeProps &
      UseWorkbenchCouncilControllerOptions & {
        readonly controller?: undefined;
      });

function WorkspaceCouncilHeaderSlotView({
  controller,
  title = "Workbench council",
  toggleLabel = "Council",
  hidePowerPill = false,
  hideFidelityBadge = false,
  onOpenChange,
  className,
  drawerClassName,
}: WorkspaceCouncilHeaderSlotChromeProps & {
  readonly controller: WorkbenchCouncilController;
}) {
  const drawerId = useId();
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openedFromMore = useRef(false);
  const prevOpenRef = useRef<boolean>(controller.isOpen);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    if (prevOpenRef.current !== controller.isOpen) {
      prevOpenRef.current = controller.isOpen;
      onOpenChangeRef.current?.(controller.isOpen);
    }
  }, [controller.isOpen]);

  useEffect(() => {
    if (!controller.isOpen || !openedFromMore.current) return;
    const frame = window.requestAnimationFrame(() => {
      openedFromMore.current = false;
      panelRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [controller.isOpen]);

  const handleToggle = () => {
    openedFromMore.current = false;
    controller.setIsOpen(!controller.isOpen);
  };

  const handleClose = () => {
    controller.setIsOpen(false);
    openedFromMore.current = false;
    const toggle = toggleButtonRef.current;
    if (toggle?.closest("[hidden]")) {
      visibleCouncilMenu(toggle.closest<HTMLElement>("[data-window-bar]"))?.focus();
    } else {
      toggle?.focus();
    }
  };

  const handleToggleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Escape" && controller.isOpen) {
      event.preventDefault();
      handleClose();
    }
  };

  const handleDrawerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Preserve inner Esc-to-reclaim (#3402) when ComposerReclaimAndTableCopyControls handles Escape.
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    handleClose();
  };

  // In a narrow window bar the toggle gives way after the status pills (useWindowBarFit order 3); the drawer stays
  // one click away in the bar's labeled More menu. Outside a window bar there is no More menu to register in.
  const registerMoreEntries = useRegisterHeaderMoreEntries();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    if (!registerMoreEntries) return undefined;
    registerMoreEntries("workbench-council", [
      {
        id: "workbench-council",
        label: title,
        icon: UsersRound,
        active: controller.isOpen,
        onSelect: () => {
          openedFromMore.current = !controllerRef.current.isOpen;
          controllerRef.current.setIsOpen(openedFromMore.current);
        },
      },
    ]);
    return () => registerMoreEntries("workbench-council", []);
  }, [registerMoreEntries, title, controller.isOpen]);

  const toggleAriaLabel = controller.isOpen
    ? `Close ${title.toLowerCase()} drawer`
    : `Open ${title.toLowerCase()} drawer`;

  return (
    <WorkbenchCouncilControllerProvider controller={controller}>
      <div
        role="group"
        aria-label="Workspace council controls"
        data-testid="workspace-council-header-slot"
        data-workspace-key={controller.workspaceKey}
        data-drawer-open={String(controller.isOpen)}
        className={cn(
          "relative inline-flex shrink-0 items-center gap-1.5 [app-region:no-drag]",
          className,
        )}
      >
        <div
          data-testid="workspace-council-header-badges"
          className="inline-flex shrink-0 items-center gap-1.5"
        >
          {/* In the window bar these pills give way first, the fidelity badge before the power pill
              (useWindowBarFit); the drawer keeps the same status. */}
          {!hidePowerPill ? (
            <span className="inline-flex" data-window-bar-collapse="2">
              <PowerAndFleetStatusPill
                status={controller.powerAndFleetStatus}
                className="px-2 py-0.5"
              />
            </span>
          ) : null}
          {!hideFidelityBadge ? (
            <span className="inline-flex" data-window-bar-collapse="1">
              <TerminalFidelityBadge
                assessment={controller.terminalFidelity}
                className="px-2 py-0.5"
              />
            </span>
          ) : null}
        </div>

        <span className="inline-flex shrink-0" data-window-bar-collapse="3">
        <Button
          ref={toggleButtonRef}
          type="button"
          size="xs"
          variant={controller.isOpen ? "selected" : "outline"}
          aria-expanded={controller.isOpen}
          aria-controls={drawerId}
          aria-label={toggleAriaLabel}
          data-testid="workspace-council-drawer-toggle"
          data-drawer-open={String(controller.isOpen)}
          onClick={handleToggle}
          onKeyDown={handleToggleKeyDown}
          className="shrink-0 text-ui-xs"
        >
          <span>{toggleLabel}</span>
          {controller.isOpen ? (
            <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          )}
        </Button>
        </span>

        {controller.isOpen ? (
          <div
            ref={panelRef}
            id={drawerId}
            role="region"
            aria-label={`${title} drawer panel`}
            data-testid="workspace-council-drawer-panel"
            onKeyDown={handleDrawerKeyDown}
            className={cn(
              "fixed top-11 right-3 z-50 w-full max-w-3xl max-h-screen overflow-y-auto rounded-xl border border-popover-border bg-popover p-2 shadow-md [app-region:no-drag]",
              drawerClassName,
            )}
          >
            <WorkbenchCouncilDrawer
              controller={controller}
              title={title}
              onClose={handleClose}
            />
          </div>
        ) : null}
      </div>
    </WorkbenchCouncilControllerProvider>
  );
}

function WorkspaceCouncilHeaderSlotManaged(
  props: WorkspaceCouncilHeaderSlotChromeProps & UseWorkbenchCouncilControllerOptions,
) {
  const {
    title,
    toggleLabel,
    hidePowerPill,
    hideFidelityBadge,
    onOpenChange,
    className,
    drawerClassName,
    initialOpen = false,
    ...controllerOptions
  } = props;

  const needsLiveCacheFeed =
    controllerOptions.promptTurns === undefined && controllerOptions.promptCacheSummary === undefined;
  const needsLiveTelemetryFeed =
    controllerOptions.telemetryTurns === undefined && controllerOptions.telemetryReport === undefined;

  const liveSessionFeed = useCouncilSessionTelemetryFeed({
    workspace: controllerOptions.workspace,
    activeSessionId: controllerOptions.activeSessionId,
    presetId: controllerOptions.initialHarnessPresetId,
    fallbackModelId: controllerOptions.presetModelId,
    promptCacheOptions: controllerOptions.promptCacheOptions,
    enabled: Boolean(controllerOptions.activeSessionId) && (needsLiveCacheFeed || needsLiveTelemetryFeed),
  });

  const controller = useWorkbenchCouncilController({
    ...controllerOptions,
    ...(needsLiveCacheFeed && liveSessionFeed.promptCacheSummary
      ? { promptCacheSummary: liveSessionFeed.promptCacheSummary }
      : {}),
    ...(needsLiveTelemetryFeed && liveSessionFeed.telemetryTurns
      ? { telemetryTurns: liveSessionFeed.telemetryTurns }
      : {}),
    ...(controllerOptions.presetModelId === undefined && liveSessionFeed.latestModelId
      ? { presetModelId: liveSessionFeed.latestModelId }
      : {}),
    initialOpen,
  });

  return (
    <WorkspaceCouncilHeaderSlotView
      controller={controller}
      title={title}
      toggleLabel={toggleLabel}
      hidePowerPill={hidePowerPill}
      hideFidelityBadge={hideFidelityBadge}
      onOpenChange={onOpenChange}
      className={className}
      drawerClassName={drawerClassName}
    />
  );
}

export function WorkspaceCouncilHeaderSlot(props: WorkspaceCouncilHeaderSlotProps) {
  if (props.controller) {
    return (
      <WorkspaceCouncilHeaderSlotView
        controller={props.controller}
        title={props.title}
        toggleLabel={props.toggleLabel}
        hidePowerPill={props.hidePowerPill}
        hideFidelityBadge={props.hideFidelityBadge}
        onOpenChange={props.onOpenChange}
        className={props.className}
        drawerClassName={props.drawerClassName}
      />
    );
  }
  return <WorkspaceCouncilHeaderSlotManaged {...props} />;
}
