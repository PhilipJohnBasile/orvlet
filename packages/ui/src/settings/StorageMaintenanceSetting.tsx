import { useCallback, useEffect, useState } from "react";
import type { StorageDatabaseSummary } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_SETTINGS_STORAGE_DB_LIST = "settings-storage-db-list";
export const TID_SETTINGS_STORAGE_DB_COMPACT = "settings-storage-db-compact";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Settings → Data & storage → Databases (specs/storage-maintenance.md): sizes, reclaimable space and Compact. */
export function StorageMaintenanceSetting() {
  const { taskOutputService } = useServices();
  const supported = Boolean(taskOutputService?.listStorageDatabases && taskOutputService.compactStorageDatabase);
  const [root, setRoot] = useState("");
  const [databases, setDatabases] = useState<StorageDatabaseSummary[] | null>(null);
  const [busy, setBusy] = useState("");

  const refresh = useCallback(async () => {
    if (!taskOutputService?.listStorageDatabases) return;
    try {
      const result = await taskOutputService.listStorageDatabases();
      setRoot(result.dataRoot);
      setDatabases(result.databases);
    } catch (error) {
      logger.warn("Could not list local databases", error);
      toast(error instanceof Error ? error.message : "Could not list local databases.", { variant: "warning" });
    }
  }, [taskOutputService]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const compact = async (path: string) => {
    if (!taskOutputService?.compactStorageDatabase) return;
    setBusy(path);
    try {
      const outcome = await taskOutputService.compactStorageDatabase({ path });
      toast(outcome.message, { variant: outcome.status === "compacted" ? "default" : "warning" });
      await refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Compaction failed.", { variant: "warning" });
    } finally {
      setBusy("");
    }
  };

  if (!supported) return null;
  return (
    <SettingsSubsection title="Databases">
      <SettingsRow
        label="Local databases"
        description="Each database's size and the space compaction could give back. Compaction works through a temporary copy and is refused while any process has the database open. Old backups are never deleted."
        controlLayout="wide"
        control={
          <ul data-testid={TID_SETTINGS_STORAGE_DB_LIST} className="space-y-2 text-ui-base">
            {databases === null ? <li>Reading…</li> : null}
            {databases?.length === 0 ? <li>No local databases found.</li> : null}
            {databases?.map((db) => (
              <li key={db.path} className="flex items-center justify-between gap-3" data-db-path={db.path}>
                <span className="break-all font-mono text-ui-sm">
                  {db.path.slice(root.length + 1) || db.name}
                  {db.error
                    ? ` — unreadable (${db.error})`
                    : ` — ${formatBytes(db.sizeBytes)}, ${formatBytes(db.reclaimableBytes)} reclaimable`}
                </span>
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  data-testid={TID_SETTINGS_STORAGE_DB_COMPACT}
                  disabled={Boolean(db.error) || db.reclaimableBytes === 0 || busy !== ""}
                  onClick={() => void compact(db.path)}
                >
                  Compact
                </Button>
              </li>
            ))}
          </ul>
        }
      />
    </SettingsSubsection>
  );
}
