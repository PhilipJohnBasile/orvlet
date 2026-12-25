import { FolderOpen, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  TID_SETTINGS_DATA_BASE_DIR_BROWSE,
  TID_SETTINGS_DATA_BASE_DIR_INPUT,
  TID_SETTINGS_DATA_BASE_DIR_SAVE,
  TID_SETTINGS_DATA_BASE_DIR_STATUS,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function DataBaseDirControl({
  dataBaseDir,
  defaultHomeDir,
  onDataBaseDirChange,
  onSelectDataBaseDir,
}: {
  dataBaseDir: string;
  defaultHomeDir: string;
  onDataBaseDirChange: (dir: string) => Promise<void>;
  onSelectDataBaseDir: () => Promise<string | null>;
}) {
  const { intl } = useOrvletIntl();
  const effectiveDir = dataBaseDir || defaultHomeDir;
  const [chosen, setChosen] = useState<string | null>(null);
  const localDataBaseDir = chosen ?? effectiveDir;
  const [isPickingDataBaseDir, setIsPickingDataBaseDir] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [errorMessageId, setErrorMessageId] = useState("settings.dataBaseDirCopyFailed");

  useEffect(() => {
    if (chosen !== effectiveDir) return;
    setChosen(null);
    setSaveState((state) => state === "error" ? "idle" : state);
  }, [chosen, effectiveDir]);

  const isDirty = localDataBaseDir.trim() !== effectiveDir;
  const isSaving = saveState === "saving";

  const handleBrowseDataBaseDir = useCallback(async () => {
    setIsPickingDataBaseDir(true);
    try {
      const selectedDir = await onSelectDataBaseDir();
      if (!selectedDir) {
        return;
      }

      // Previously, an arbitrary string could be passed in, and entering the wrong path would still trigger a full data copy.
      // Here it only receives the real folder path returned by the system directory window, updating the draft value first and then triggering migration uniformly via "Save",
      // Avoid mixing two operations with different risk levels: "Browse directory" and "Execute Data Migration".
      setChosen(selectedDir);
      if (saveState !== "idle") {
        setSaveState("idle");
      }
    } finally {
      setIsPickingDataBaseDir(false);
    }
  }, [onSelectDataBaseDir, saveState]);

  const handleSave = useCallback(async () => {
    const trimmed = localDataBaseDir.trim();
    const newValue = trimmed === defaultHomeDir ? "" : trimmed;
    setSaveState("saving");
    try {
      await onDataBaseDirChange(newValue);
      setSaveState("saved");
    } catch {
      setErrorMessageId("settings.dataBaseDirCopyFailed");
      setSaveState("error");
    }
  }, [defaultHomeDir, localDataBaseDir, onDataBaseDirChange]);

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-64 flex-1 items-center gap-2">
          <FolderOpen className="size-4 shrink-0 text-foreground-subtle" />
          <Input
            size="lg"
            data-testid={TID_SETTINGS_DATA_BASE_DIR_INPUT}
            value={localDataBaseDir}
            readOnly
            disabled={isSaving || isPickingDataBaseDir}
            placeholder={intl.formatMessage({ id: "settings.dataBaseDirPlaceholder" })}
            title={localDataBaseDir || undefined}
            className="min-w-0 flex-1 font-mono"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={TID_SETTINGS_DATA_BASE_DIR_BROWSE}
            disabled={isSaving || isPickingDataBaseDir}
            onClick={() => void handleBrowseDataBaseDir()}
          >
            {intl.formatMessage({ id: "settings.dataBaseDirBrowse" })}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid={TID_SETTINGS_DATA_BASE_DIR_SAVE}
            disabled={!isDirty || isSaving || isPickingDataBaseDir}
            onClick={() => void handleSave()}
          >
            {isSaving ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              intl.formatMessage({ id: "settings.dataBaseDirSave" })
            )}
          </Button>
        </div>
      </div>
      {saveState === "saving" ? (
        <p
          data-testid={TID_SETTINGS_DATA_BASE_DIR_STATUS}
          data-state="saving"
          className="text-ui-base text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.dataBaseDirCopying" })}
        </p>
      ) : saveState === "saved" ? (
        <p
          data-testid={TID_SETTINGS_DATA_BASE_DIR_STATUS}
          data-state="saved"
          className="text-ui-base text-amber-600 dark:text-amber-400"
        >
          {intl.formatMessage({ id: "settings.dataBaseDirRestartRequired" })}
        </p>
      ) : saveState === "error" ? (
        <p
          data-testid={TID_SETTINGS_DATA_BASE_DIR_STATUS}
          data-state="error"
          className="text-ui-base text-destructive"
        >
          {intl.formatMessage({ id: errorMessageId })}
        </p>
      ) : null}
    </div>
  );
}
