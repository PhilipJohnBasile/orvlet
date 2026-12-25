// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Mount-ready Desktop Workbench Council Drawer wiring PromptCacheBreakInspectorPanel (#3407),
 * TrajectoryTimeTravelPanel (#3408), ZeroEgressAndSavingsHeader (#3411), FleetCapacityPlannerCard
 * (#3391), HarnessPresetSwitcherCard (#3428), ComposerReclaimAndTableCopyControls (#3402/#3404),
 * WebFetchOriginScopePill (#3402), and AutonomousShellQuantGuardBanner (#3394).
 */
import { useRef, type KeyboardEvent } from "react";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.js";
import { AutonomousShellQuantGuardBanner } from "./AutonomousShellQuantGuardBanner.js";
import { ComposerReclaimAndTableCopyControls } from "./ComposerReclaimAndTableCopyControls.js";
import { FleetSurface } from "./FleetSurface.js";
import { HarnessPresetSwitcherCard } from "./HarnessPresetSwitcherCard.js";
import { PromptCacheBreakInspectorPanel } from "./PromptCacheBreakInspectorPanel.js";
import { TrajectoryTimeTravelPanel } from "./TrajectoryTimeTravelPanel.js";
import { WebFetchOriginScopePill } from "./WebFetchOriginScopePill.js";
import { ZeroEgressAndSavingsHeader } from "./ZeroEgressAndSavingsHeader.js";
import {
  PowerAndFleetStatusPill,
  TerminalFidelityBadge,
  type PowerAndFleetStatusPillProps,
  type TerminalFidelityBadgeProps,
} from "./WorkbenchCouncilStatusBadges.js";
import {
  WORKBENCH_COUNCIL_TABS,
  type WorkbenchCouncilController,
} from "./useWorkbenchCouncilController.js";

export {
  PowerAndFleetStatusPill,
  TerminalFidelityBadge,
  type PowerAndFleetStatusPillProps,
  type TerminalFidelityBadgeProps,
};

export interface WorkbenchCouncilDrawerProps {
  readonly controller: WorkbenchCouncilController;
  readonly title?: string;
  readonly onClose?: () => void;
  readonly className?: string;
}

export function WorkbenchCouncilDrawer({
  controller,
  title = "Workbench council",
  onClose,
  className,
}: WorkbenchCouncilDrawerProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = WORKBENCH_COUNCIL_TABS.length;
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % count
        : event.key === "ArrowLeft"
          ? (index - 1 + count) % count
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : -1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextTab = WORKBENCH_COUNCIL_TABS[nextIndex];
    if (!nextTab) return;
    controller.setActiveTab(nextTab.id);
    tabRefs.current[nextIndex]?.focus();
  };

  if (!controller.isOpen) {
    return (
      <div
        role="region"
        aria-label="Collapsed workbench council bar"
        data-testid="workbench-council-collapsed"
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-card-border bg-card px-3 py-2",
          className,
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-base font-medium text-foreground">{title}</span>
          <PowerAndFleetStatusPill status={controller.powerAndFleetStatus} />
          <TerminalFidelityBadge assessment={controller.terminalFidelity} />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="workbench-council-expand"
          onClick={() => controller.setIsOpen(true)}
        >
          Open drawer
        </Button>
      </div>
    );
  }

  const showQuantGuardBanner =
    controller.terminalFidelity !== null && controller.terminalFidelity.badge !== "terminal_safe";

  return (
    <Card
      size="sm"
      role="region"
      aria-label="Workbench council drawer"
      data-surface="council"
      data-testid="workbench-council-drawer"
      className={cn("min-w-0", className)}
    >
      <CardHeader className="gap-2.5 border-b border-border">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-ui-lg font-semibold text-foreground">{title}</CardTitle>
            <div className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtlest">
              <span data-testid="workbench-council-workspace-key" className="truncate font-mono">
                {controller.workspaceKey}
              </span>
              {controller.activeModelId ? (
                <Badge variant="secondary" data-testid="workbench-council-active-model" className="font-mono">
                  {controller.activeModelId}
                </Badge>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="workbench-council-collapse"
              onClick={() => controller.setIsOpen(false)}
            >
              Collapse
            </Button>
            {onClose ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="workbench-council-close"
                onClick={onClose}
              >
                Close
              </Button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2" aria-label="Live runtime status badges">
          <PowerAndFleetStatusPill status={controller.powerAndFleetStatus} />
          <TerminalFidelityBadge assessment={controller.terminalFidelity} />
        </div>

        {showQuantGuardBanner ? (
          <AutonomousShellQuantGuardBanner
            assessment={controller.terminalFidelity}
            cautionConfirmed={controller.quantCautionConfirmed}
            onCautionConfirmChange={controller.setQuantCautionConfirmed}
            onRunAutonomousShell={controller.onRunAutonomousShell}
          />
        ) : null}

        <div
          role="tablist"
          aria-label="Workbench council sections"
          data-testid="workbench-council-tablist"
          className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-surface p-1"
        >
          {WORKBENCH_COUNCIL_TABS.map((tab, index) => {
            const isActive = controller.activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                id={`workbench-tab-${tab.id}`}
                aria-selected={isActive}
                aria-controls={`workbench-tabpanel-${tab.id}`}
                tabIndex={isActive ? 0 : -1}
                data-testid={`workbench-tab-${tab.id}`}
                onClick={() => controller.setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-ui-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  isActive
                    ? "border-border-hover bg-selected font-semibold text-foreground dark:bg-card-selected"
                    : "border-transparent bg-transparent font-medium text-foreground-subtle hover:bg-hover hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </CardHeader>

      <CardContent className="min-w-0">
        <div
          role="tabpanel"
          id={`workbench-tabpanel-${controller.activeTab}`}
          aria-labelledby={`workbench-tab-${controller.activeTab}`}
          data-testid={`workbench-tabpanel-${controller.activeTab}`}
          className="min-w-0"
        >
          {controller.activeTab === "cache-inspector" ? (
            <PromptCacheBreakInspectorPanel
              turns={controller.promptTurns}
              summary={controller.promptCacheSummary}
              options={controller.promptCacheOptions}
              selectedTurnIndex={controller.selectedCacheTurnIndex}
              onSelectTurn={controller.selectCacheTurn}
            />
          ) : null}
          {controller.activeTab === "trajectory" ? (
            <TrajectoryTimeTravelPanel
              store={controller.trajectoryStore}
              activeBranchId={controller.activeBranchId}
              compareBranchId={controller.compareBranchId}
              activeTurnId={controller.activeTurnId}
              onSelectBranch={controller.selectBranch}
              onSelectCompareBranch={controller.selectCompareBranch}
              onScrubTurn={controller.scrubTurn}
              onForkFromTurn={controller.forkFromTurn}
              nowMs={controller.nowMs}
            />
          ) : null}
          {controller.activeTab === "egress-savings" ? (
            <ZeroEgressAndSavingsHeader
              egressReport={controller.egressReport}
              egressInput={controller.egressInput}
              savingsReport={controller.savingsReport}
              tokenSamples={controller.tokenSamples}
              activeSessionId={controller.activeSessionId}
              rateCards={controller.rateCards}
              selectedRateCardId={controller.selectedRateCardId}
              onSelectRateCard={controller.selectRateCard}
              customRateOverride={controller.customRateOverride}
              onCustomRateOverrideChange={controller.setCustomRateOverride}
              refusalTaxonomy={controller.refusalTaxonomy}
              telemetryReport={controller.telemetryReport}
              telemetryTurns={controller.telemetryTurns}
              telemetryPresetId={controller.telemetryPresetId}
            />
          ) : null}
          {controller.activeTab === "capacity" ? (
            <FleetSurface
              input={controller.fleetCapacityInput}
              plan={controller.fleetPlan}
              sidecarUmaGiB={controller.sidecarUmaGiB}
              onSelectAdditionalLane={controller.selectFleetAdditionalLane}
            />
          ) : null}
          {controller.activeTab === "presets" ? (
            <HarnessPresetSwitcherCard
              modelId={controller.harnessModelId}
              selectedPresetId={controller.selectedHarnessPresetId}
              onSelectPreset={controller.selectHarnessPreset}
              telemetryReport={controller.telemetryReport}
              telemetryTurns={controller.telemetryTurns}
            />
          ) : null}
          {controller.activeTab === "composer-controls" ? (
            <div className="space-y-3">
              <ComposerReclaimAndTableCopyControls
                reclaimState={controller.reclaimState}
                onReclaimResult={controller.handleReclaimResult}
                onDraftChange={controller.updateDraft}
                onRemoveAttachment={controller.removeAttachment}
                plainTextMode={controller.plainTextMode}
                onPlainTextModeChange={controller.setPlainTextMode}
                tableData={controller.tableData}
                onCopyTable={controller.handleCopyTable}
              />
              <WebFetchOriginScopePill
                store={controller.webFetchStore}
                onStoreChange={controller.setWebFetchStore}
                candidateUrl={controller.webFetchCandidateUrl}
                nowMs={controller.nowMs}
              />
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
