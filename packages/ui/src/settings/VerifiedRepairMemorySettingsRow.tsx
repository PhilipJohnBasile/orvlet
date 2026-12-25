// Settings → Memory → Remember verified repairs (specs/verified-repair-memory.md). Off by default.
// The setting lives in the local Host's settings; its repair loops admit and recall fixes.
import { useCallback, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, Trash2Icon } from "lucide-react";
import type { TaskLoopWorkspaceRef, VerifiedFixSummary } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_SETTINGS_VERIFIED_REPAIR_MEMORY_SWITCH = "settings-verified-repair-memory-switch";
export const TID_SETTINGS_VERIFIED_REPAIR_MEMORY_FORGET = "settings-verified-repair-memory-forget";
export const TID_SETTINGS_VERIFIED_REPAIR_MEMORY_LIST_TOGGLE = "settings-verified-repair-memory-list-toggle";

const LABEL = "Remember verified repairs";

export function VerifiedRepairMemorySettingsRow({
  workspace,
}: {
  workspace?: TaskLoopWorkspaceRef;
} = {}) {
  const { settings, update } = useSettings();
  const taskLoops = useOptionalBaseWorkspaceServices()?.taskLoopService;
  const [forgetting, setForgetting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [loadingFixes, setLoadingFixes] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [fixes, setFixes] = useState<VerifiedFixSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const enabled = settings?.verifiedRepairMemoryEnabled === true;

  const loadFixes = useCallback(async () => {
    if (!taskLoops?.listVerifiedFixes || !workspace?.workspacePath) return;
    setLoadingFixes(true);
    setListError(null);
    try {
      setFixes(await taskLoops.listVerifiedFixes(workspace));
    } catch (error: unknown) {
      logger.warn("[memory] could not list remembered repairs", error);
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingFixes(false);
    }
  }, [taskLoops, workspace]);

  const toggleList = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) void loadFixes();
  };

  const deleteFix = async (entryId: string) => {
    if (!taskLoops?.deleteVerifiedFix || !workspace?.workspacePath) return;
    setDeletingId(entryId);
    setListError(null);
    try {
      const result = await taskLoops.deleteVerifiedFix({ ...workspace, entryId });
      if (result.removed) {
        setFixes((prev) => (prev ? prev.filter((item) => item.entryId !== entryId) : prev));
        toast("Remembered repair deleted.");
      }
    } catch (error: unknown) {
      logger.warn("[memory] could not delete remembered repair", error);
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingId(null);
    }
  };

  const canInspect = Boolean(taskLoops?.listVerifiedFixes && workspace?.workspacePath);

  return (
    <div>
      <SettingsRow
        label={LABEL}
        description="When a repair loop's exact check fails and then passes after the agent's change, remember that fix for this project. Later repair loops on the same revision get it as a reference to re-verify; nothing is applied automatically."
        control={
          <div className="flex flex-wrap items-center gap-2">
            {canInspect ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={expanded}
                data-testid={TID_SETTINGS_VERIFIED_REPAIR_MEMORY_LIST_TOGGLE}
                onClick={toggleList}
              >
                {expanded ? (
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                )}
                View remembered
              </Button>
            ) : null}
            {taskLoops?.forgetVerifiedFixes ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={forgetting}
                data-testid={TID_SETTINGS_VERIFIED_REPAIR_MEMORY_FORGET}
                onClick={() => {
                  setForgetting(true);
                  void taskLoops
                    .forgetVerifiedFixes!({})
                    .then((result) => {
                      setFixes([]);
                      toast(result.removed > 0 ? "Remembered repairs were deleted." : "No repairs were remembered.");
                    })
                    .catch((error: unknown) => logger.warn("[memory] could not delete remembered repairs", error))
                    .finally(() => setForgetting(false));
                }}
              >
                Forget remembered repairs
              </Button>
            ) : null}
            <Switch
              aria-label={LABEL}
              checked={enabled}
              data-testid={TID_SETTINGS_VERIFIED_REPAIR_MEMORY_SWITCH}
              onCheckedChange={(checked) => {
                void update({ verifiedRepairMemoryEnabled: checked }).catch((error: unknown) =>
                  logger.warn("[memory] could not save the verified repair memory setting", error),
                );
              }}
            />
          </div>
        }
      />
      {expanded && canInspect ? (
        <div
          className="space-y-2 border-t border-border bg-surface px-4 py-3 text-ui-sm"
          data-testid="settings-verified-repair-memory-list"
        >
          {loadingFixes ? (
            <p className="text-foreground-subtle">Loading remembered repairs…</p>
          ) : listError ? (
            <p role="alert" className="text-destructive">
              {listError}
            </p>
          ) : !fixes || fixes.length === 0 ? (
            <p className="text-foreground-subtle" data-testid="settings-verified-repair-memory-empty">
              No verified repairs are remembered for this project.
            </p>
          ) : (
            <ul className="space-y-2">
              {fixes.map((fix) => (
                <li
                  key={fix.entryId}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
                  data-testid={`settings-verified-repair-item-${fix.entryId}`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-mono text-ui-xs text-foreground">
                      {fix.failure.stage}: {fix.failure.command}
                    </div>
                    <div className="text-ui-xs text-foreground-subtle">
                      Revision <span className="font-mono">{fix.revisionBefore.slice(0, 12)}</span> ·{" "}
                      {fix.diffChars.toLocaleString("en-US")} chars ·{" "}
                      {new Date(fix.verifiedAt).toLocaleString("en-US")}
                    </div>
                  </div>
                  {taskLoops?.deleteVerifiedFix ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={deletingId === fix.entryId}
                      aria-label={`Delete remembered repair ${fix.entryId}`}
                      data-testid={`settings-verified-repair-delete-${fix.entryId}`}
                      onClick={() => void deleteFix(fix.entryId)}
                    >
                      <Trash2Icon className="size-3.5" aria-hidden="true" />
                      Delete
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
