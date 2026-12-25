/**
 * Composer affordance for Computer Use (specs/computer-use.md, "Composer entry"). Rendered only on a
 * desktop that supports Computer Use, for a local workspace. While the feature is off it is a muted
 * "Computer Use: off" chip that only opens Settings → Computer Use; once on it shows whether
 * Computer Use is ready, missing a permission or acting right now. Clicking stops an active run,
 * otherwise it opens Settings → Computer Use. It never turns Computer Use on.
 */
import { memo, useCallback } from "react";
import { MonitorCogIcon } from "lucide-react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { useComputerUseStatus } from "@/hooks/useComputerUseStatus.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

export type ComputerUseComposerState = "hidden" | "off" | "ready" | "needs-permission" | "active";

export function resolveComputerUseComposerState(input: {
  supported: boolean;
  enabled: boolean;
  remote: boolean;
  accessibility: boolean | null;
  activeApp: string | null;
}): ComputerUseComposerState {
  if (!input.supported || input.remote) return "hidden";
  if (!input.enabled) return "off";
  if (input.activeApp) return "active";
  if (input.accessibility === false) return "needs-permission";
  return "ready";
}

function V4ComposerComputerUseEntryImpl({ workspaceIdentity }: { workspaceIdentity?: string }) {
  const platform = useOptionalPlatform();
  const services = useOptionalServices();
  if (!platform?.getComputerUseStatus || !services) return null;
  return <ComputerUseEntryMounted workspaceIdentity={workspaceIdentity} />;
}

function ComputerUseEntryMounted({ workspaceIdentity }: { workspaceIdentity?: string }) {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const { status } = useComputerUseStatus();
  const { settings } = useSettings();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const state = resolveComputerUseComposerState({
    supported: status?.supported === true,
    enabled: settings?.computerUseEnabled === true,
    remote: Boolean(workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity)),
    accessibility: status?.accessibility ?? null,
    activeApp: status?.activeApp ?? null,
  });

  const onClick = useCallback(() => {
    if (state === "active") {
      void platform?.stopComputerUse?.();
      return;
    }
    setPendingSettingsSectionIntent("computerUse");
    openSettingsTab?.();
  }, [openSettingsTab, platform, state]);

  if (state === "hidden" || !status) return null;
  if (state === "off") {
    return (
      <ControlHintTooltip title={intl.formatMessage({ id: "composer.computerUse.offTooltip" })}>
        <Button
          type="button"
          variant="ghost"
          size="default"
          data-testid="v4-composer-computer-use"
          data-computer-use-state="off"
          data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.computerUseOff}
          aria-label={intl.formatMessage({ id: "composer.computerUse.offAriaLabel" })}
          onClick={onClick}
          className="group/cua h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base text-foreground-subtle"
        >
          <MonitorCogIcon className="size-4 shrink-0" aria-hidden />
          <span className="hidden whitespace-nowrap @xl/composer:inline-flex group-data-[composer-compact=true]/cua:hidden">
            {intl.formatMessage({ id: "composer.computerUse.off" })}
          </span>
        </Button>
      </ControlHintTooltip>
    );
  }
  const tooltip =
    state === "active"
      ? `Using ${status.activeApp}. Click or press ${status.stopShortcut} to stop.`
      : state === "needs-permission"
        ? "Computer Use needs the Accessibility permission. Open settings."
        : `Computer Use is on. The agent asks before using each app. Stop with ${status.stopShortcut}.`;

  return (
    <ControlHintTooltip title={tooltip}>
      <Button
        type="button"
        variant="ghost"
        size="default"
        data-testid="v4-composer-computer-use"
        data-computer-use-state={state}
        data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.computerUse}
        aria-label={state === "active" ? "Stop Computer Use" : "Computer Use"}
        onClick={onClick}
        className="group/cua h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base"
      >
        <MonitorCogIcon
          className={
            "size-4 shrink-0 " +
            (state === "active"
              ? "animate-pulse text-warning"
              : state === "needs-permission"
                ? "text-warning"
                : "")
          }
          aria-hidden
        />
        <span className="hidden whitespace-nowrap @xl/composer:inline-flex group-data-[composer-compact=true]/cua:hidden">
          {state === "active" ? `Using ${status.activeApp}` : "Computer Use"}
        </span>
      </Button>
    </ControlHintTooltip>
  );
}

export const V4ComposerComputerUseEntry = memo(V4ComposerComputerUseEntryImpl);
