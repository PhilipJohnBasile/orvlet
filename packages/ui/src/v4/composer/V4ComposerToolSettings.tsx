/**
 * Composer "Tool settings" popover (specs/ui-in-context-settings.md, P4-3). Web search, Computer Use,
 * Browser, Browser memory and Memory use the same keys and the same plugin as their Settings pages.
 * Turning a tool on only enables it: the existing approval flow still asks at first use. Settings pages stay.
 * Turning Computer Use on while Accessibility is not confirmed shows "needs permission" at once with an
 * Open settings link (specs/computer-use.md, "Composer entry"); the link only navigates.
 */
import { memo, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useComputerUseStatus } from "@/hooks/useComputerUseStatus.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { setPendingSettingsSectionIntent, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { buildComposerToolRows, composerToolPatch, type ComposerToolId } from "@/v4/composer/composerToolSettingsModel.js";
import { ComposerBrowserUseRow } from "@/v4/composer/ComposerBrowserUseRow.js";

function ToolSettingsMounted({ workspacePath, workspaceIdentity }: { workspacePath?: string; workspaceIdentity?: string }) {
  const { settings, update } = useSettings();
  const { intl } = useOrvletIntl();
  const computerUseAvailable = Boolean(useOptionalPlatform()?.getComputerUseStatus);
  const { status: computerUseStatus, refresh: refreshComputerUseStatus } = useComputerUseStatus();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remote = Boolean(workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity));
  const stored = settings ?? {};
  const rows = buildComposerToolRows(stored, { remote });

  const toggle = async (id: ComposerToolId, next: boolean) => {
    setError(null);
    try {
      await update(composerToolPatch(id, next, stored));
      // Re-read the permission right away so the row reflects it without waiting for focus.
      if (id === "computerUse" && next) void refreshComputerUseStatus();
    } catch (updateError) {
      logger.warn("[ComposerToolSettings] update failed", updateError);
      setError("Could not save the setting.");
    }
  };

  const openSection = (section: SettingsSectionId) => {
    setPendingSettingsSectionIntent(section);
    openSettingsTab?.();
    setOpen(false);
  };
  // Unknown (not yet read) counts as unconfirmed: the note shows at once and clears when granted.
  const computerUseNeedsPermission =
    computerUseAvailable && computerUseStatus?.supported !== false && computerUseStatus?.accessibility !== true;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="default"
          data-testid="composer-tool-settings"
          aria-label="Tool settings"
          className="h-7 w-fit rounded-lg px-1.5 py-1.5 text-ui-base"
        >
          <SlidersHorizontal className="size-4 shrink-0" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-3" data-testid="composer-tool-settings-panel">
        <div className="mb-2 text-ui-sm font-medium">Tool settings</div>
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-ui-base">{row.label}</div>
                <div className="text-ui-sm text-muted-foreground">{row.description}</div>
                {row.id === "computerUse" && row.checked && computerUseNeedsPermission ? (
                  <div className="text-ui-sm text-warning" data-testid="composer-tool-computerUse-needs-permission">
                    {intl.formatMessage({ id: "composer.computerUse.needsPermission" })}{" "}
                    <button
                      type="button"
                      className="underline"
                      data-testid="composer-tool-computerUse-open-settings"
                      onClick={() => openSection("computerUse")}
                    >
                      {intl.formatMessage({ id: "composer.computerUse.openSettings" })}
                    </button>
                  </div>
                ) : null}
                <button
                  type="button"
                  className="text-ui-sm text-muted-foreground underline"
                  onClick={() => openSection(row.section)}
                >
                  More in Settings
                </button>
              </div>
              <input
                type="checkbox"
                role="switch"
                data-testid={`composer-tool-${row.id}`}
                aria-label={row.label}
                checked={row.checked}
                onChange={(event) => void toggle(row.id, event.target.checked)}
              />
            </li>
          ))}
          <ComposerBrowserUseRow workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
        </ul>
        <p className="mt-2 text-ui-sm text-muted-foreground">The agent still asks before using a tool the first time.</p>
        {error ? <p className="mt-1 text-ui-sm text-destructive">{error}</p> : null}
      </PopoverContent>
    </Popover>
  );
}

function V4ComposerToolSettingsImpl({ workspacePath, workspaceIdentity }: { workspacePath?: string; workspaceIdentity?: string }) {
  const services = useOptionalServices();
  if (!services) return null;
  return <ToolSettingsMounted workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
}

export const V4ComposerToolSettings = memo(V4ComposerToolSettingsImpl);
