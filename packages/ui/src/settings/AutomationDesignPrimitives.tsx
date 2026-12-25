import { TID_AUTOMATION_CREATE_MANUALLY, TID_AUTOMATION_CREATE_MENU } from "@orvlet/shared";
import type { ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Switch } from "@/components/ui/switch.js";
import { AutomationChevronDownIcon, AutomationInfoIcon } from "@/settings/AutomationIcons.js";
import { Button } from "@/components/ui/button.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";

export {
  AutomationAddScheduleIcon,
  AutomationCancelActionIcon,
  AutomationChevronDownIcon,
  AutomationClockIcon,
  AutomationContinueIcon,
  AutomationEditActionIcon,
  AutomationExternalLinkIcon,
  AutomationIdleTimeIcon,
  AutomationInfoIcon,
  AutomationMoreHorizontalIcon,
  AutomationPauseActionIcon,
  AutomationPausedIcon,
  AutomationRefreshIcon,
  AutomationRunNowIcon,
  AutomationTrashIcon,
} from "@/settings/AutomationIcons.js";

// The margin added to labels inside space-y is affected by the font's line box, so the actual visual gap is less than the intended 6px.
export const AUTOMATION_FORM_FIELD_CLASSNAME = "flex flex-col gap-1.5";

export type AutomationSettingsHistoryTab = "settings" | "history";

/** The run history is empty for time-sharing and idle-time sharing, preventing the transparent white and card container styles from shifting again. */
export function AutomationHistoryEmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-[226px] items-center justify-center rounded-xl border border-border bg-surface/40 px-4 text-center text-ui-base text-foreground-subtle">
      {children}
    </div>
  );
}

/** Visually style the page's Hooks scope tabs as pills, to avoid the detailed page section style shifting. */
export function AutomationSettingsHistoryTabs({
  value,
  settingsLabel,
  historyLabel,
  onValueChange,
}: {
  value: AutomationSettingsHistoryTab;
  settingsLabel: string;
  historyLabel: string;
  onValueChange: (value: AutomationSettingsHistoryTab) => void;
}) {
  return (
    <SettingsSegmentedTabs
      value={value}
      items={[
        { value: "settings", label: settingsLabel },
        { value: "history", label: historyLabel },
      ]}
      onValueChange={onValueChange}
    />
  );
}

/** Keep-awake tips; the switch value is read by the caller from the global shared settings, not from a page-level mock store. */
export function AutomationKeepAwakeNotice({
  checked,
  onChange,
  showGeneralSettingsLink = false,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  showGeneralSettingsLink?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const openGeneralSettings = () => {
    setPendingSettingsSectionIntent("general");
    openSettingsTab?.();
  };
  // The desktop breakpoint left the vertical inner edge of the indicator bar empty, causing an actual style deviation from the 12px spec.
  return (
    <div
      data-automations-keep-awake
      className="flex min-h-10 w-full items-center justify-between gap-4 border-t border-border/75 pt-3.5"
    >
      {/* Same setting and wording as Settings → General, so there is one term for it. */}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.keepAwakeWhileRunning" })}
        </div>
        {showGeneralSettingsLink ? (
          <p className="text-ui-sm text-foreground-subtle">
            <button
              type="button"
              onClick={openGeneralSettings}
              className="rounded-sm text-left text-link underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {intl.formatMessage({ id: "automations.keepAwakeSameAsGeneral" })}
            </button>
          </p>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.keepAwakeWhileRunningDescription" })}
          </p>
        )}
      </div>
      <Switch
        checked={checked}
        aria-label={intl.formatMessage({ id: "settings.keepAwakeWhileRunning" })}
        onCheckedChange={onChange}
        size="sm"
      />
    </div>
  );
}

export function AutomationCreateDropdown({
  onViaChat,
  onManually,
}: {
  onViaChat: () => void;
  onManually: () => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <DropdownMenu>
      <div className="inline-flex h-7 items-center rounded-lg bg-primary">
        <Button
          type="button"
          variant="default"
          size="default"
          className="rounded-r-none border-0 focus-visible:z-10"
          data-testid={TID_AUTOMATION_CREATE_MANUALLY}
          onClick={onManually}
        >
          {intl.formatMessage({ id: "automations.createManually" })}
        </Button>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="default"
            size="icon"
            data-testid={TID_AUTOMATION_CREATE_MENU}
            aria-label={intl.formatMessage({ id: "automations.createMoreWays" })}
            title={intl.formatMessage({ id: "automations.createMoreWays" })}
            className="rounded-l-none border-0 border-l border-primary-foreground/60 focus-visible:z-10"
          >
            <AutomationChevronDownIcon size={14} />
          </Button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="end" sideOffset={4} className="w-auto min-w-0">
        <DropdownMenuItem className="pr-6" onSelect={onViaChat}>
          {intl.formatMessage({ id: "automations.createViaChat" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
