import { FolderOpen } from "lucide-react";
import {
  DesktopCommandIds,
  TID_SETTINGS_EXTERNAL_AGENT_IMPORT_BUTTON,
  TID_SETTINGS_DATA_FOLDER_PATH,
  TID_SETTINGS_DATA_FOLDER_REVEAL,
  TID_SETTINGS_DATA_STORAGE_CLEANUP,
  type IPlatformService,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { DataBaseDirControl } from "@/settings/DataBaseDirControl.js";
import { EncryptedStorageSettings } from "@/settings/EncryptedStorageSettings.js";
import { ProjectStatePurgeSetting } from "@/settings/ProjectStatePurgeSetting.js";
import { PromptHistorySetting } from "@/settings/PromptHistorySetting.js";
import { StorageMaintenanceSetting } from "@/settings/StorageMaintenanceSetting.js";
import { SecureWipeSetting } from "@/settings/SecureWipeSetting.js";
import { RawConfigEditorDialog } from "@/settings/RawConfigEditorDialog.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** Joins POSIX path segments; the base is the stored or default data base folder. */
export function joinHostPath(_hostPlatform: string, base: string, ...segments: string[]): string {
  const trimmedBase = base.replace(/\/+$/, "");
  return [trimmedBase, ...segments].join("/");
}

/** `{dataBaseDir}/.orvlet`, the data root described in specs/orvlet-identity.md. */
export function resolveDataRootPath(options: {
  dataBaseDir: string;
  defaultHomeDir: string;
  hostPlatform: string;
}): string {
  const base = options.dataBaseDir.trim() || options.defaultHomeDir;
  return base ? joinHostPath(options.hostPlatform, base, ".orvlet") : "";
}

export async function revealFolder(
  platform: Pick<IPlatformService, "openInFileManager">,
  intl: IntlInstance,
  path: string,
): Promise<void> {
  try {
    const result = await platform.openInFileManager(path);
    if (!result.success) {
      toast(
        intl.formatMessage(
          { id: "settings.revealFolderFailed" },
          { error: result.error ?? intl.formatMessage({ id: "settings.revealFolderUnknown" }) },
        ),
      );
    }
  } catch (error) {
    toast(
      intl.formatMessage(
        { id: "settings.revealFolderFailed" },
        { error: error instanceof Error ? error.message : String(error) },
      ),
    );
  }
}

export function DataStorageSection({
  dataBaseDir,
  defaultHomeDir,
  hostPlatform,
  isDesktop,
  platform,
  onDataBaseDirChange,
  onSelectDataBaseDir,
  onOpenOnboardingDialog,
}: {
  dataBaseDir: string;
  defaultHomeDir: string;
  hostPlatform: string;
  isDesktop?: boolean;
  platform: Pick<IPlatformService, "openInFileManager" | "executeDesktopCommand">;
  onDataBaseDirChange: (dir: string) => Promise<void>;
  onSelectDataBaseDir: () => Promise<string | null>;
  onOpenOnboardingDialog: () => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const dataRootPath = resolveDataRootPath({ dataBaseDir, defaultHomeDir, hostPlatform });

  return (
    <div className="space-y-8">
      <SettingsSubsection title={t("settings.dataStorage.locationGroup")}>
        <SettingsRow
          label={t("settings.dataBaseDir")}
          description={t("settings.dataBaseDirDescription")}
          control={null}
          detail={
            <DataBaseDirControl
              dataBaseDir={dataBaseDir}
              defaultHomeDir={defaultHomeDir}
              onDataBaseDirChange={onDataBaseDirChange}
              onSelectDataBaseDir={onSelectDataBaseDir}
            />
          }
        />
        <SettingsRow
          label={t("settings.dataStorage.dataFolder")}
          description={
            <span
              data-testid={TID_SETTINGS_DATA_FOLDER_PATH}
              className="break-all font-mono text-ui-sm"
            >
              {dataRootPath || t("settings.dataStorage.dataFolderUnknown")}
            </span>
          }
          control={
            isDesktop && dataRootPath ? (
              <Button
                type="button"
                size="lg"
                variant="outline"
                data-testid={TID_SETTINGS_DATA_FOLDER_REVEAL}
                onClick={() => void revealFolder(platform, intl, dataRootPath)}
              >
                <FolderOpen className="size-4" />
                {t("settings.showInFinder")}
              </Button>
            ) : null
          }
        />
        <p className="border-t border-border px-4 py-3 text-ui-base leading-6 text-foreground-subtle">
          {t("settings.dataStorage.adoptionNote")}
        </p>
      </SettingsSubsection>

      {isDesktop ? <EncryptedStorageSettings /> : null}

      {isDesktop ? (
        <SettingsSubsection title={t("settings.dataStorage.cleanupGroup")}>
          <SettingsRow
            label={t("settings.dataStorage.cleanup")}
            description={t("settings.dataStorage.cleanupDescription")}
            control={
              <Button
                type="button"
                size="lg"
                variant="outline"
                data-testid={TID_SETTINGS_DATA_STORAGE_CLEANUP}
                // Opens the Resource Manager's Storage tab with the dry-run preview; nothing is deleted here.
                onClick={() =>
                  void platform.executeDesktopCommand(DesktopCommandIds.OpenStorageCleanup)
                }
              >
                {t("settings.dataStorage.cleanupAction")}
              </Button>
            }
          />
        </SettingsSubsection>
      ) : null}

      {isDesktop ? <StorageMaintenanceSetting /> : null}
      {isDesktop ? <ProjectStatePurgeSetting /> : null}
      <PromptHistorySetting />
      <SecureWipeSetting />

      <SettingsSubsection title="Configuration file">
        <SettingsRow
          label="Edit settings as JSON"
          description="View and change the values of every Settings page in ~/.orvlet/v2/setting.json. Changes are checked before they are saved."
          controlLayout="wide"
          control={<RawConfigEditorDialog />}
        />
      </SettingsSubsection>

      <SettingsSubsection title={t("settings.dataStorage.importGroup")}>
        <SettingsRow
          label={t("settings.onboarding")}
          description={t("settings.onboardingDescription")}
          control={
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid={TID_SETTINGS_EXTERNAL_AGENT_IMPORT_BUTTON}
              onClick={onOpenOnboardingDialog}
            >
              {t("settings.onboardingOpen")}
            </Button>
          }
        />
      </SettingsSubsection>

      {isDesktop ? (
        <SettingsSubsection title={t("settings.dataStorage.resetGroup")}>
          <SettingsRow
            label={t("settings.dataStorage.deleteAllData")}
            description={t("settings.dataStorage.deleteAllDataDescription")}
            control={
              <Button
                type="button"
                size="lg"
                variant="destructive"
                // Main shows the native confirmation with the exact folder and does nothing on Cancel.
                onClick={() => void platform.executeDesktopCommand(DesktopCommandIds.ClearAllData)}
              >
                {t("settings.dataStorage.deleteAllDataAction")}
              </Button>
            }
          />
        </SettingsSubsection>
      ) : null}
    </div>
  );
}
