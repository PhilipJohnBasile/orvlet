// The job panel of a large memory import (specs/memory-import-batches.md, row 2520): building,
// running, needs-retry and done states, the failed rows with their own Retry, and the job actions.
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  memoryImportProgress,
  type MemoryImportJobState,
  type MemoryImportView,
} from "@orvlet/shared/memory-import-batch";

export const TID_MEMORY_IMPORT_JOB = "settings-memory-import-job";
export const TID_MEMORY_IMPORT_JOB_STATE = "settings-memory-import-job-state";
export const TID_MEMORY_IMPORT_JOB_RESUME = "settings-memory-import-job-resume";
export const TID_MEMORY_IMPORT_JOB_RETRY_ALL = "settings-memory-import-job-retry-all";
export const TID_MEMORY_IMPORT_JOB_CLEAR = "settings-memory-import-job-clear";
export const TID_MEMORY_IMPORT_JOB_FAILED = "settings-memory-import-job-failed";
export const TID_MEMORY_IMPORT_JOB_RETRY = "settings-memory-import-job-retry";

function entryContent(text: string): string {
  try {
    const value = JSON.parse(text) as { content?: unknown };
    return typeof value?.content === "string" ? value.content : text;
  } catch {
    return text;
  }
}

export function MemoryImportJobPanel({
  job,
  view,
  building,
  running,
  error,
  onResume,
  onRetry,
  onClear,
}: {
  job: MemoryImportJobState | null;
  view: MemoryImportView;
  building: boolean;
  running: boolean;
  error: string | null;
  onResume: () => void;
  onRetry: (id?: string) => void;
  onClear: () => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const progress = job ? memoryImportProgress(job) : null;
  const failed = job?.items.filter((item) => item.status === "failed") ?? [];
  return (
    <div className="space-y-2 rounded-xl bg-surface p-3" data-testid={TID_MEMORY_IMPORT_JOB}>
      <p
        className="text-ui-sm font-medium text-foreground"
        role="status"
        data-testid={TID_MEMORY_IMPORT_JOB_STATE}
      >
        {view === "building"
          ? t("settings.memory.import.job.building")
          : view === "done"
            ? t("settings.memory.import.job.done", {
                saved: progress?.saved ?? 0,
                total: progress?.total ?? 0,
              })
            : view === "needs-retry"
              ? t("settings.memory.import.job.needsRetry", {
                  failed: progress?.failed ?? 0,
                  total: progress?.total ?? 0,
                })
              : view === "running"
                ? t("settings.memory.import.job.running", {
                    saved: (progress?.saved ?? 0) + (progress?.failed ?? 0),
                    total: progress?.total ?? 0,
                  })
                : t("settings.memory.import.job.empty")}
      </p>
      {job && view !== "done" && !running ? (
        <p className="text-ui-sm text-foreground-subtle">
          {t("settings.memory.import.job.interrupted")}
        </p>
      ) : null}
      {error ? (
        <p className="text-ui-sm text-destructive" role="status">
          {error}
        </p>
      ) : null}
      {failed.length ? (
        <div className="space-y-1" data-testid={TID_MEMORY_IMPORT_JOB_FAILED}>
          {failed.slice(0, 20).map((item) => (
            <div key={item.id} className="flex min-w-0 items-start gap-2 text-ui-sm">
              <span className="min-w-0 flex-1 break-words">
                {entryContent(item.text).slice(0, 200)}
                <span className="block text-ui-xs text-foreground-subtle">
                  {t("settings.memory.import.job.failedItem", { error: item.error ?? "" })}
                </span>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={running}
                data-testid={`${TID_MEMORY_IMPORT_JOB_RETRY}-${item.id}`}
                onClick={() => onRetry(item.id)}
              >
                {t("settings.memory.import.job.retryOne")}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {view === "running" && !running && !building ? (
          <Button
            size="sm"
            variant="outline"
            data-testid={TID_MEMORY_IMPORT_JOB_RESUME}
            onClick={onResume}
          >
            {t("settings.memory.import.job.resume")}
          </Button>
        ) : null}
        {view === "needs-retry" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={running}
            data-testid={TID_MEMORY_IMPORT_JOB_RETRY_ALL}
            onClick={() => onRetry()}
          >
            {t("settings.memory.import.job.retryFailed")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={running}
          data-testid={TID_MEMORY_IMPORT_JOB_CLEAR}
          onClick={onClear}
        >
          {t("settings.memory.import.job.clear")}
        </Button>
      </div>
    </div>
  );
}
