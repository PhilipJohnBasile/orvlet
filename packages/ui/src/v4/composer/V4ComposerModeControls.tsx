import { memo, useCallback, useEffect, useMemo } from "react";
import { LightbulbIcon, XIcon, ChevronDownIcon } from "lucide-react";
import {
  TID_CHAT_MODE_SELECT_TRIGGER,
  TID_CHAT_MODE_SELECT_ITEM,
  TID_V4_COMPOSER_INPUT,
  ORVLET_AGENT_PROVIDER,
  getOrvletAgentAvailableModes,
  testId,
  type OrvletConfigOption,
} from "@orvlet/shared";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  getModeOptionDisplayLabel,
  getModeOptionDescriptionMessageId,
  resolveModeOptionIcon,
} from "@/chat-input-toolbar/display.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import {
  getNextCycledModeValue,
  useToolbarShortcutBindings,
} from "@/v4/composer/toolbarShortcuts.js";
import { toast } from "@/components/ui/toast.js";
import { useCommandSandboxSettings } from "@/hooks/useCommandSandboxSettings.js";
import {
  isPermissionModeAllowed,
  permissionModeBlockedMessage,
} from "@orvlet/shared/managed-requirements";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import type { V4ComposerToolbarProps } from "@/v4/composer/V4ComposerToolbar.js";
import {
  ComposerModeSegmentedPill,
  resolveSwitchCommandsForIntent,
  type ComposerIntentMode,
} from "@/v4/composer/ComposerModeSegmentedPill.js";

function noop(): void {}

/** Plan is independent; the three permissions remain single; only edit the draft, do not change the order at Runtime. */
function V4ComposerModeSwitchImpl({
  workspacePath,
  externalPlanOnly = false,
  taskPermissionModes,
  workspaceIdentity,
  provider,
  draftConfig,
  disabled,
  activeConfigPicker,
  onConfigPickerOpenChange,
  onSwitchMode,
}: Pick<
  V4ComposerToolbarProps,
  | "externalPlanOnly"
  | "taskPermissionModes"
  | "workspacePath"
  | "workspaceIdentity"
  | "provider"
  | "draftConfig"
  | "disabled"
  | "activeConfigPicker"
  | "onConfigPickerOpenChange"
  | "onSwitchMode"
>) {
  const { intl } = useOrvletIntl();
  const displayProvider = provider ?? ORVLET_AGENT_PROVIDER;
  const modeShortcutLabel = useShortcutCommandLabel("cycleSessionMode");
  const modes = getOrvletAgentAvailableModes();
  const permissions = modes.filter((mode) => mode.id !== "plan" && (!taskPermissionModes || taskPermissionModes.includes(mode.id)));
  const planAllowed = !taskPermissionModes || taskPermissionModes.includes("plan");
  useEffect(() => {
    if (!planAllowed && draftConfig?.planEnabled) onSwitchMode("plan-off");
  }, [draftConfig?.planEnabled, onSwitchMode, planAllowed]);
  // Managed requirements of the agent's machine (specs/managed-policy.md): disallowed modes are
  // shown disabled and skipped by the mode-cycle shortcut; the runtime refuses them too.
  const managedRequirements =
    useCommandSandboxSettings({ workspacePath, workspaceIdentity }).view?.managedRequirements ?? null;
  const selected = permissions.find((mode) => mode.id === (externalPlanOnly ? "build" : draftConfig?.mode));
  const label = (mode: (typeof modes)[number]) =>
    taskPermissionModes && mode.id === "build" ? "Supervised" : getModeOptionDisplayLabel(intl, displayProvider, { value: mode.id, name: mode.name });
  const plan = modes.find((mode) => mode.id === "plan")!;
  const planLabel = label(plan);
  // After decomposing Plan into an independent menu option, it is still necessary to retain the original menu description and reuse the same internationalized display.
  const planDescriptionId = getModeOptionDescriptionMessageId(displayProvider, { value: plan.id });
  const modeOption = useMemo<OrvletConfigOption>(
    () => ({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: draftConfig?.mode ?? "build",
      options: getOrvletAgentAvailableModes()
        .filter((mode) => !externalPlanOnly && mode.id !== "plan" && (!taskPermissionModes || taskPermissionModes.includes(mode.id)) && isPermissionModeAllowed(managedRequirements, mode.id))
        .map((mode) => ({ value: mode.id, name: mode.name })),
    }),
    [draftConfig?.mode, externalPlanOnly, managedRequirements, taskPermissionModes],
  );
  // Every mode change (menu or ⌃⇧M) is announced, so a keyboard change is never silent.
  const currentMode = draftConfig?.mode;
  const switchMode = useCallback(
    (value: string) => {
      if (value === "plan" && !planAllowed) return;
      if (externalPlanOnly && value !== "plan" && value !== "plan-off") return;
      if (value === currentMode) return;
      if (value !== "plan" && value !== "plan-off" && taskPermissionModes && !taskPermissionModes.includes(value)) return;
      if (value !== "plan" && value !== "plan-off" && !isPermissionModeAllowed(managedRequirements, value)) {
        toast(permissionModeBlockedMessage(value, managedRequirements), { variant: "warning" });
        return;
      }
      onSwitchMode(value);
      let message: string | null = null;
      if (value === "plan" || value === "plan-off") {
        message = intl.formatMessage({
          id: value === "plan" ? "chat.toolbar.mode.planOn" : "chat.toolbar.mode.planOff",
        });
      } else {
        const mode = getOrvletAgentAvailableModes().find((candidate) => candidate.id === value);
        if (mode) {
          message = intl.formatMessage(
            { id: "chat.toolbar.mode.changed" },
            {
              mode: getModeOptionDisplayLabel(intl, displayProvider, {
                value: mode.id,
                name: mode.name,
              }),
            },
          );
        }
      }
      if (message) toast(message);
    },
    [currentMode, displayProvider, externalPlanOnly, intl, managedRequirements, onSwitchMode, planAllowed, taskPermissionModes],
  );
  const cycle = useCallback(() => {
    if (externalPlanOnly) { switchMode(draftConfig?.planEnabled ? "plan-off" : "plan"); return; }
    const next = getNextCycledModeValue(modeOption);
    if (next) switchMode(next);
  }, [draftConfig?.planEnabled, externalPlanOnly, modeOption, switchMode]);
  useToolbarShortcutBindings({
    hasAnyOption: Boolean(selected),
    toolbarDisabled: disabled,
    modelMenuDisabled: true,
    modeOption,
    onCycleSessionMode: cycle,
    onOpenModelMenu: noop,
    onCycleThoughtLevel: noop,
  });
  const selectIntent = useCallback(
    (target: ComposerIntentMode) => {
      for (const command of resolveSwitchCommandsForIntent(target, currentMode, draftConfig?.planEnabled)) {
        switchMode(command);
      }
    },
    [currentMode, draftConfig?.planEnabled, switchMode],
  );
  const buildAllowed =
    !externalPlanOnly &&
    permissions.some((mode) => (mode.id === "edit" || mode.id === "yolo" || mode.id === "turbo") && isPermissionModeAllowed(managedRequirements, mode.id));
  const activeSelection = selected ?? (taskPermissionModes ? permissions[0] : undefined);
  if (!activeSelection) return null;
  const Icon = resolveModeOptionIcon(activeSelection.id);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {!externalPlanOnly ? (
        <>
          <span className="hidden select-none pl-0.5 text-ui-sm font-medium text-foreground-subtle @[580px]/composer:inline">
            Mode
          </span>
          <ComposerModeSegmentedPill
            currentMode={selected?.id}
            planEnabled={draftConfig?.planEnabled}
            planAllowed={planAllowed}
            buildAllowed={buildAllowed}
            disabled={disabled}
            onSelectIntent={selectIntent}
          />
          <span aria-hidden="true" className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-border @lg/composer:inline-block" />
        </>
      ) : null}
      <DropdownMenu
        open={activeConfigPicker === "mode"}
        onOpenChange={(open) => onConfigPickerOpenChange("mode", open)}
      >
        <ControlHintTooltip
          // The label can collapse to the icon, so the hint names the current mode too.
          title={`${intl.formatMessage({ id: "chat.toolbar.mode.currentLabel" }, { mode: selected ? label(selected) : "Choose access" })}. ${intl.formatMessage({ id: "chat.toolbar.mode.label" })}`}
          shortcut={modeShortcutLabel}
          side="bottom"
          align="start"
          sideOffset={8}
          open={activeConfigPicker === "mode" ? false : undefined}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              data-testid={TID_CHAT_MODE_SELECT_TRIGGER}
              // The label and chevron stay visible from `@lg/composer` (32rem) upward so split-pane
              // chat keeps the active permission mode legible while secondary chips give way first.
              aria-label={intl.formatMessage(
                { id: "chat.toolbar.mode.currentLabel" },
                { mode: selected ? label(selected) : "Choose access" },
              )}
              className={cn(
                "group/mode size-7 gap-1 rounded-lg p-0 text-ui-sm font-normal text-foreground-subtle hover:text-foreground",
                "@lg/composer:w-auto @lg/composer:px-1.5",
                (selected?.id === "yolo" || selected?.id === "turbo") &&
                  "font-medium text-warning hover:text-warning",
              )}
            >
              <Icon className="size-3.5 shrink-0" />
              <span className="hidden @lg/composer:inline">
                {selected ? label(selected) : "Choose access"}
              </span>
              <ChevronDownIcon className="hidden size-3.5 shrink-0 @lg/composer:block" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={10}
          className="w-80 p-1.5"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!isCoarseTouchDevice())
              document
                .querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
                ?.focus();
          }}
        >
          {planAllowed && (
            <>
              <DropdownMenuLabel className="pt-1">Planning</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={draftConfig?.planEnabled ?? false}
                onCheckedChange={(checked) => switchMode(checked ? "plan" : "plan-off")}
                data-testid={testId(TID_CHAT_MODE_SELECT_ITEM, "plan")}
                className="min-h-13 items-start gap-2.5 py-2"
              >
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                  <LightbulbIcon className="size-4" />
                </span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium text-foreground">{planLabel}</span>
                  {planDescriptionId && (
                    <span className="text-ui-xs leading-snug text-foreground-subtle">
                      {intl.formatMessage({ id: planDescriptionId })}
                    </span>
                  )}
                </span>
              </DropdownMenuCheckboxItem>
            </>
          )}
          {planAllowed && !externalPlanOnly && <DropdownMenuSeparator />}
          {externalPlanOnly ? (
            <DropdownMenuRadioGroup value={draftConfig?.planEnabled ? "plan" : "code"} onValueChange={value => switchMode(value === "plan" ? "plan" : "plan-off")}>
              <DropdownMenuRadioItem value="code">Code</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          ) : (
            <>
              <DropdownMenuLabel className={planAllowed ? "pt-0.5" : "pt-1"}>
                Execution autonomy
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup value={selected?.id ?? ""} onValueChange={switchMode}>
                {permissions.map((mode) => {
                  const ModeIcon = resolveModeOptionIcon(mode.id);
                  const descriptionId = getModeOptionDescriptionMessageId(displayProvider, {
                    value: mode.id,
                  });
                  const isElevated = mode.id === "yolo" || mode.id === "turbo";
                  return (
                    <DropdownMenuRadioItem
                      key={mode.id}
                      value={mode.id}
                      disabled={!isPermissionModeAllowed(managedRequirements, mode.id)}
                      data-testid={testId(TID_CHAT_MODE_SELECT_ITEM, mode.id)}
                      className="min-h-13 items-start gap-2.5 py-2"
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg",
                          isElevated
                            ? "bg-warning/15 text-warning"
                            : "bg-surface text-foreground-subtle",
                        )}
                      >
                        <ModeIcon className="size-4" />
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="flex items-center gap-1.5">
                          <span className="font-medium text-foreground">{label(mode)}</span>
                          {mode.id === "turbo" ? (
                            <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-ui-xs font-medium text-warning">
                              Unsandboxed
                            </span>
                          ) : null}
                        </span>
                        {!isPermissionModeAllowed(managedRequirements, mode.id) && (
                          <span className="text-ui-xs leading-snug text-foreground-subtle">
                            {managedRequirements?.appliedRestrictedProfile && (mode.id === "yolo" || mode.id === "turbo" || mode.id === "auto")
                              ? "Not allowed by the restricted profile."
                              : "Not allowed by your administrator."}
                          </span>
                        )}
                        {descriptionId && (
                          <span className="text-ui-xs leading-snug text-foreground-subtle">
                            {intl.formatMessage({ id: descriptionId })}
                          </span>
                        )}
                      </span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {draftConfig?.planEnabled && (
        <span data-testid="v4-composer-plan-marker" className="flex items-center gap-1">
          <span
            role="separator"
            aria-orientation="vertical"
            className="h-3 w-px shrink-0 bg-border"
          />
          <ControlHintTooltip title={intl.formatMessage({ id: "chat.plan.removeMarker" })} side="top" sideOffset={6}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.planMarker}
              onClick={() => switchMode("plan-off")}
              aria-label={intl.formatMessage({ id: "chat.plan.removeMarker" })}
              className="group/plan size-7 gap-1 rounded-lg p-0 text-ui-sm text-foreground-subtle hover:text-foreground @xl/composer:w-auto @xl/composer:px-2 text-foreground-subtle hover:text-foreground-subtle data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0"
            >
              <LightbulbIcon className="size-4 group-hover/plan:hidden group-focus-visible/plan:hidden" />
              <XIcon className="hidden size-4 group-hover/plan:block group-focus-visible/plan:block" />
              <span className="hidden @xl/composer:inline group-data-[composer-compact=true]/plan:hidden">
                {intl.formatMessage({ id: "mode.plan" })}
              </span>
            </Button>
          </ControlHintTooltip>
        </span>
      )}
    </div>
  );
}
export const V4ComposerModeSwitch = memo(V4ComposerModeSwitchImpl);
