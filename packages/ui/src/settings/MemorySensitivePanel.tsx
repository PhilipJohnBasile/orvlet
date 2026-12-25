// Settings → Memory → Include sensitive topics (row 1765, specs/memory-sensitive-topics.md): the
// switch (off by default), the reviewable notice of every sensitive save, and the confirmation that
// turning the switch off removes the sensitive entries. Government ID numbers and financial account
// numbers are never saved, whatever this switch says.
import { useState } from "react";
import type { OrvletMemoryReviewResult, OrvletMemoryRevision } from "@orvlet/shared";
import { testId } from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const TID_MEMORY_SENSITIVE_SWITCH = "settings-memory-sensitive-switch";
export const TID_MEMORY_SENSITIVE_NOTICE = "settings-memory-sensitive-notice";
export const TID_MEMORY_SENSITIVE_KEEP = "settings-memory-sensitive-keep";
export const TID_MEMORY_SENSITIVE_DELETE = "settings-memory-sensitive-delete";
export const TID_MEMORY_SENSITIVE_KEEP_ALL = "settings-memory-sensitive-keep-all";
export const TID_MEMORY_SENSITIVE_OFF_CONFIRM = "settings-memory-sensitive-off-confirm";

export function MemorySensitivePanel({
  data,
  busy,
  revise,
  onDelete,
}: {
  data: OrvletMemoryReviewResult;
  busy: boolean;
  revise: (revision: OrvletMemoryRevision) => Promise<boolean>;
  onDelete: (name: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const sensitiveCount = data.memories.filter((memory) => memory.sensitive.length > 0).length;
  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-start justify-between gap-4 rounded-lg bg-surface px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="text-ui-sm font-medium text-foreground">{t("settings.memory.sensitive.title")}</div>
          <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.sensitive.description")}</p>
        </div>
        <Switch
          checked={data.includeSensitive}
          disabled={busy}
          aria-label={t("settings.memory.sensitive.title")}
          data-testid={TID_MEMORY_SENSITIVE_SWITCH}
          onCheckedChange={(checked) => {
            if (checked) void revise({ action: "setIncludeSensitive", enabled: true });
            else setConfirmingOff(true);
          }}
        />
      </div>

      {data.sensitiveNotices.length > 0 ? (
        <div className="space-y-2" data-testid={TID_MEMORY_SENSITIVE_NOTICE}>
          <div className="flex items-center justify-between gap-3">
            <h4 className="text-ui-sm font-medium text-foreground">{t("settings.memory.sensitive.noticesTitle")}</h4>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid={TID_MEMORY_SENSITIVE_KEEP_ALL}
              onClick={() => void revise({ action: "reviewSensitive", ids: "all" })}
            >
              {t("settings.memory.sensitive.keepAll")}
            </Button>
          </div>
          {data.sensitiveNotices.map((notice) => (
            <div key={notice.id} className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-surface px-4 py-2">
              <span className="min-w-0 truncate text-ui-sm text-foreground">
                {t("settings.memory.sensitive.notice", { name: notice.name, categories: notice.categories.join(", ") })}
              </span>
              <span className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid={testId(TID_MEMORY_SENSITIVE_KEEP, notice.id)}
                  onClick={() => void revise({ action: "reviewSensitive", ids: [notice.id] })}
                >
                  {t("settings.memory.sensitive.keep")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid={testId(TID_MEMORY_SENSITIVE_DELETE, notice.id)}
                  onClick={() => onDelete(notice.name)}
                >
                  {t("settings.memory.review.delete")}
                </Button>
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.memory.sensitive.offTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.memory.sensitive.offDescription", { count: sensitiveCount })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("settings.memory.review.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid={TID_MEMORY_SENSITIVE_OFF_CONFIRM}
              onClick={() => {
                setConfirmingOff(false);
                void revise({ action: "setIncludeSensitive", enabled: false });
              }}
            >
              {t("settings.memory.sensitive.offConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
