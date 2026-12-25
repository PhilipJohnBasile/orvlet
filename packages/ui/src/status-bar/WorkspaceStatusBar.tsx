import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { EyeOffIcon, ListIcon } from "lucide-react";
import { formatModelDisplayName, type OrvletEngineSupervisorState } from "@orvlet/shared";
import { BACKGROUND_PROFILES, type BackgroundProfile } from "@orvlet/shared/background-activity";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { formatMs } from "@/developer-tools/requestTiming.js";
import { consumeUsageChipRequest, observeUsageChipRequest } from "@/lib/usageChipRequest.js";
import { useBackgroundActivity } from "@/hooks/useBackgroundActivity.js";
import { BACKGROUND_PROFILE_LABELS, describeBackgroundActivity } from "@/lib/backgroundActivityLabel.js";
import { useBackgroundActivityStore } from "@/store/backgroundActivityStore.js";
import { useServices } from "@/hooks/useServices.js";
import { useSessionDebug } from "@/hooks/useSessionDebug.js";
import { usePresentationModeSetting } from "@/hooks/usePresentationModeSetting.js";
import { useStatusBarItems } from "@/hooks/useStatusBarItems.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import { logger } from "@/logger.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { AppUsagePanel } from "@/settings/usage-stats/AppUsagePanel.js";
import { LoadedModelsPopoverBody } from "@/status-bar/LoadedModelsPopoverBody.js";
import { subscribeObservedEngineState } from "@/status-bar/engineStateBroadcast.js";
import { ModelRequestMonitorDialog } from "@/status-bar/ModelRequestMonitorDialog.js";
import { ExtensionWidgetsStatusItem } from "@/status-bar/ExtensionWidgetsStatusItem.js";
import {
  STATUS_BAR_ITEMS,
  STATUS_BAR_ITEM_LABELS,
  formatEngineLoadedPill,
  statusBarFacts,
  statusBarTaskPhaseKey,
  toggleStatusBarItem,
  usageChipLabel,
  type StatusBarItem,
} from "@/status-bar/statusBarModel.js";
import { formatTokensPerSecondRate } from "@/v4/turnPerformance.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

const SESSION_DEBUG_ITEMS: readonly StatusBarItem[] = ["speed", "cache", "requests"];
const STATIC_ITEM_CLASS =
  "flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-ui-sm text-foreground-subtle tabular-nums";
const ITEM_CLASS =
  "flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-ui-sm text-foreground-subtle tabular-nums hover:bg-surface-hover hover:text-foreground";

const NO_MODEL_LABEL = "No model loaded";

const BACKGROUND_PROFILE_HINTS: Record<BackgroundProfile, string> = {
  balanced: "60 s · pauses in Low Power / locked",
  performance: "15 s · never pauses",
  "battery-saver": "300 s · pauses on battery",
  custom: "Custom intervals & pause rules",
};

function engineModelLabel(state: OrvletEngineSupervisorState | undefined): string {
  if (!state || state.process === "unavailable") return "Local models";
  const model = state.process === "running" ? state.status?.model : undefined;
  return model ? model.name || model.id : NO_MODEL_LABEL;
}

/**
 * The task status bar (specs/status-bar.md): live facts of the open task's model use and the
 * loaded local models, with items the user chooses. Reads through existing services only.
 */
export function WorkspaceStatusBar({
  workspacePath,
  workspaceIdentity,
  taskId,
  taskTitle,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  taskTitle?: string;
}) {
  const { items, setItems, reset } = useStatusBarItems();
  const background = useBackgroundActivity();
  const backgroundProfile = useBackgroundActivityStore((state) => state.profile);
  const setBackgroundProfile = useBackgroundActivityStore((state) => state.setProfile);
  const backgroundLabel = describeBackgroundActivity(background);
  const presentation = usePresentationModeSetting();
  const { providerSettingsService } = useServices();
  // The cost and loaded-model items re-read when a request completes, which the debug read tells.
  const needsDebug = items.some((item) => SESSION_DEBUG_ITEMS.includes(item) || item === "cost" || item === "models" || item === "extensions");
  // The open task's phase: when its turn starts, stops or is interrupted the bar reads at once, so
  // a request the turn ended is not shown as running until the next 2-second read.
  const readTaskPhaseKey = useCallback(
    () => statusBarTaskPhaseKey(listLiveSessionsIndexes(), { workspacePath, workspaceIdentity, taskId }),
    [taskId, workspaceIdentity, workspacePath],
  );
  const taskPhaseKey = useSyncExternalStore(observeAllSessionsIndexes, readTaskPhaseKey, readTaskPhaseKey);
  const debug = useSessionDebug({
    workspacePath,
    workspaceIdentity,
    taskId,
    enabled: Boolean(taskId) && needsDebug,
    intervalMs: 2_000,
    skipWhenHidden: true,
    refreshKey: taskPhaseKey,
  });
  const facts = statusBarFacts(debug);
  const cost = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey: facts.completedMainTurnCount,
    enabled: items.includes("cost"),
  });
  const [engineState, setEngineState] = useState<OrvletEngineSupervisorState | undefined>(undefined);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const tabStore = useTabStoreApi();
  const showsUsage = items.includes("cost");
  // Row 2945: Settings > Usage (new layout) asks for the usage popover; honoured only while the cost item is on.
  useEffect(() => {
    if (!showsUsage) return;
    if (consumeUsageChipRequest()) setUsageOpen(true);
    return observeUsageChipRequest(() => {
      if (consumeUsageChipRequest()) setUsageOpen(true);
    });
  }, [showsUsage]);

  const readEngineState = useCallback(async () => {
    try {
      setEngineState(await providerSettingsService.getOrvletEngineState());
    } catch (error) {
      logger.debug("[status-bar] reading the engine state failed", error);
    }
  }, [providerSettingsService]);

  // Main's view of the engine (never starts it): on mount, when a request completes, and when in-window Engine views observe fresh state.
  const showsModels = items.includes("models");
  useEffect(() => {
    if (!showsModels) return undefined;
    void readEngineState();
    return subscribeObservedEngineState(setEngineState);
  }, [facts.completedMainTurnCount, readEngineState, showsModels]);

  const loadedPill = formatEngineLoadedPill(engineState);
  const loadedDisplayName = loadedPill ? formatModelDisplayName(loadedPill.name) : null;
  const modelLabel = engineModelLabel(engineState);
  const loadedModelPopoverItem =
    showsModels && (loadedPill !== null || (Boolean(taskId) && modelLabel !== NO_MODEL_LABEL)) ? (
      <Popover open={modelsOpen} onOpenChange={setModelsOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="flex h-6 min-w-0 shrink items-center gap-1 rounded-sm px-1.5 text-ui-sm text-foreground-subtle tabular-nums hover:bg-surface-hover hover:text-foreground"
            data-status-bar-item="models"
            data-testid="status-bar-loaded-model-pill"
            aria-label={
              loadedPill
                ? `${loadedDisplayName ?? loadedPill.name}${loadedPill.footprintLabel ? `, Engine ${loadedPill.footprintLabel}` : ""}`
                : modelLabel
            }
            title={
              loadedPill
                ? `Loaded local model: ${loadedPill.name}${loadedPill.footprintLabel ? ` (${loadedPill.footprintLabel})` : ""} — click to manage or unload`
                : "Loaded local models"
            }
          >
            <span className="max-w-[18ch] truncate font-mono">{loadedDisplayName ?? modelLabel}</span>
            {loadedPill?.footprintLabel ? (
              <span className="ml-1 shrink-0 text-ui-sm tabular-nums text-foreground-subtlest">
                Engine {loadedPill.footprintLabel}
              </span>
            ) : null}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" className="w-auto p-3">
          {modelsOpen ? <LoadedModelsPopoverBody onEngineState={setEngineState} /> : null}
        </PopoverContent>
      </Popover>
    ) : null;

  // Presentation mode (specs/app-ui-refresh-2026-10.md §1) is shown as active even without a task.
  const presentationItem = presentation.active ? (
    <button
      type="button"
      className={ITEM_CLASS}
      data-status-bar-item="presentation"
      title="Presentation mode is on: email, organization and home folder are hidden. Click to turn it off."
      onClick={presentation.toggle}
    >
      <EyeOffIcon className="size-3" aria-hidden="true" />
      Presentation mode
    </button>
  ) : null;
  const backgroundActivityItem = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={ITEM_CLASS}
          data-status-bar-item="background"
          data-testid="status-bar-background"
          aria-label={`${backgroundLabel}. Change background activity profile`}
          title="Background refresh profile (PR status, worktree HEAD, LAN engine checks). Click to switch."
        >
          <span>{backgroundLabel}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-64">
        <DropdownMenuLabel>Background activity</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={backgroundProfile}
          onValueChange={(value) => setBackgroundProfile(value as BackgroundProfile)}
        >
          {BACKGROUND_PROFILES.map((id) => (
            <DropdownMenuRadioItem key={id} value={id} data-testid={`status-bar-background-option-${id}`}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{BACKGROUND_PROFILE_LABELS[id]}</span>
                <span className="text-ui-xs text-foreground-subtlest">{BACKGROUND_PROFILE_HINTS[id]}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            setPendingSettingsSection("general");
            tabStore.getState().openSettingsTab();
          }}
        >
          Configure in Settings…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const customizeMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={ITEM_CLASS} aria-label="Customize status bar" title="Customize status bar" data-status-bar-customize="">
          <span>Customize</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top">
        <DropdownMenuLabel>Status bar items</DropdownMenuLabel>
        {STATUS_BAR_ITEMS.map((item) => (
          <DropdownMenuCheckboxItem
            key={item}
            checked={items.includes(item)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={() => setItems(toggleStatusBarItem(items, item))}
          >
            {STATUS_BAR_ITEM_LABELS[item]}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => reset()}>
          <ListIcon className="size-3.5" aria-hidden="true" />
          Reset to default
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (!taskId) {
    return (
      <div
        className="@container/status-bar flex h-9 shrink-0 items-center gap-1 overflow-hidden border-t border-border bg-background px-3"
        data-testid="workspace-status-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
          {backgroundActivityItem}
          {loadedModelPopoverItem}
          {presentationItem}
        </div>
        {customizeMenu}
      </div>
    );
  }

  const costSummary = cost.totalSummary;
  const hasCost = costSummary?.costUsd !== undefined;

  return (
    <div
      className="@container/status-bar flex h-9 shrink-0 items-center gap-1 overflow-hidden border-t border-border bg-background px-3"
      data-testid="workspace-status-bar"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
        {backgroundActivityItem}
        {/* Metrics without a value yet stay out of the bar (specs/status-bar.md, "Bar"). */}
        {items.includes("speed") && facts.tokensPerSecond !== undefined ? (
          <span
            className={`${STATIC_ITEM_CLASS} hidden @[760px]/status-bar:flex`}
            data-status-bar-item="speed"
            data-fast-decode={facts.tokensPerSecond >= 40 ? "true" : "false"}
            title={`Output speed of the latest agent step${facts.firstTokenMs !== undefined ? ` · TTFT ${formatMs(facts.firstTokenMs)}` : ""}`}
          >
            {facts.firstTokenMs !== undefined ? `First token ${formatMs(facts.firstTokenMs)} · ` : ""}
            {formatTokensPerSecondRate(facts.tokensPerSecond)}
          </span>
        ) : null}
        {items.includes("cache") && facts.cacheHitRate !== undefined ? (
          <span className={`${STATIC_ITEM_CLASS} hidden @[1040px]/status-bar:flex`} data-status-bar-item="cache" title="Prompt KV cache hit rate of this task's agent steps">
            {`KV hit rate ${Math.round(facts.cacheHitRate * 100)}%`}
          </span>
        ) : null}
        {items.includes("requests") ? (
          <button
            type="button"
            className={`${ITEM_CLASS} hidden @[680px]/status-bar:flex`}
            data-status-bar-item="requests"
            title="Open the model request monitor"
            onClick={() => setMonitorOpen(true)}
          >
            {facts.requestCount} {facts.requestCount === 1 ? "request" : "requests"}
            {facts.runningCount > 0 ? ` · ${facts.runningCount} running` : ""}
          </button>
        ) : null}
        {loadedModelPopoverItem}
        {items.includes("extensions") ? (
          <ExtensionWidgetsStatusItem
            workspacePath={workspacePath}
            {...(workspaceIdentity ? { workspaceIdentity } : {})}
            refreshKey={facts.completedMainTurnCount}
            className={ITEM_CLASS}
          />
        ) : null}
        {presentationItem}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {items.includes("cost") ? (
          <Popover open={usageOpen} onOpenChange={setUsageOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={ITEM_CLASS}
                data-status-bar-item="cost"
                data-status-bar-usage=""
                title="Open usage"
              >
                {usageChipLabel(
                  hasCost
                    ? formatCostUsd(costSummary?.costUsd, { partial: (costSummary?.unpricedTokens ?? 0) > 0 && costSummary?.costUsd !== undefined })
                    : undefined,
                )}
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" side="top" className="max-h-[70vh] w-[min(720px,90vw)] overflow-auto p-3" data-usage-chip-popover="">
              {usageOpen ? (
                <AppUsagePanel
                  workspacePath={workspacePath}
                  {...(workspaceIdentity ? { workspaceIdentity } : {})}
                  onSetPrice={() => {
                    // An unpriced model's price is entered in Settings → Models (row 3118).
                    setPendingSettingsSection("modelProvider");
                    tabStore.getState().openSettingsTab();
                    setUsageOpen(false);
                  }}
                />
              ) : null}
            </PopoverContent>
          </Popover>
        ) : null}
        {customizeMenu}
      </div>
      <ModelRequestMonitorDialog
        target={monitorOpen ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), taskId } : null}
        title={taskTitle}
        onOpenChange={(open) => setMonitorOpen(open)}
      />
    </div>
  );
}
