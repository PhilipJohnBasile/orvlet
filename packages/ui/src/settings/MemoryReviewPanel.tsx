// Settings → Memory → Review memories (specs/memory-review-corrections.md): every memory of the
// selected project with its summary, time label and source trace; edits, permanent deletion,
// exclusions and restores of replaced memories. All changes go to the CLI's memory store through
// the Host memory service (useProjectMemoryReview).
import { Fragment, useState } from "react";
import { testId } from "@orvlet/shared";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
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
import { Input } from "@/components/ui/input.js";
import { useProjectMemoryReview, type MemoryReviewService } from "@/hooks/useProjectMemoryReview.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { MemoryReviewEntryRow } from "@/settings/MemoryReviewEntryRow.js";
import { MemoryImportExportPanel } from "@/settings/MemoryImportExportPanel.js";
import { MemorySensitivePanel } from "@/settings/MemorySensitivePanel.js";

export const TID_MEMORY_REVIEW = "settings-memory-review";
export const TID_MEMORY_REVIEW_NOTICE = "settings-memory-review-notice";
export const TID_MEMORY_REVIEW_DELETE_CONFIRM = "settings-memory-review-delete-confirm";
export const TID_MEMORY_REVIEW_PHRASE_INPUT = "settings-memory-review-phrase-input";
export const TID_MEMORY_REVIEW_PHRASE_ADD = "settings-memory-review-phrase-add";
export const TID_MEMORY_REVIEW_EXCLUSION_REMOVE = "settings-memory-review-exclusion-remove";
export const TID_MEMORY_REVIEW_RESTORE = "settings-memory-review-restore";

export function MemoryReviewPanel({ service, workspaceId, projectLabel }: { service: MemoryReviewService; workspaceId: string; projectLabel?: string }) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const review = useProjectMemoryReview(service, workspaceId);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [phrase, setPhrase] = useState("");
  const data = review.review;

  return (
    <section data-testid={TID_MEMORY_REVIEW} className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-ui-base font-medium text-foreground">{t("settings.memory.review.title")}</h3>
        <p className="text-ui-sm text-foreground-subtle">
          {t("settings.memory.review.description")}
          {data ? ` ${t("settings.memory.review.today", { date: data.today })}` : ""}
        </p>
      </div>

      {review.notice ? (
        <Alert data-testid={TID_MEMORY_REVIEW_NOTICE}>
          <AlertDescription>{review.notice}</AlertDescription>
        </Alert>
      ) : null}
      {review.error ? (
        <Alert>
          <AlertDescription>{review.unsupported ? t("settings.memory.review.unavailable") : review.error}</AlertDescription>
        </Alert>
      ) : null}

      {review.status === "loading" && !data ? (
        <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.review.loading")}</p>
      ) : null}

      {data ? (
        <>
          <MemorySensitivePanel data={data} busy={review.busy} revise={review.revise} onDelete={setDeleting} />
          {data.memories.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.review.empty")}</p>
          ) : (
            <div className="overflow-hidden rounded-xl bg-surface">
              {data.memories.map((entry, index) => (
                <Fragment key={entry.name}>
                  {index > 0 ? <div className="h-px bg-border/50" aria-hidden="true" /> : null}
                  <MemoryReviewEntryRow
                    entry={entry}
                    busy={review.busy}
                    onSave={(changes) => review.revise({ action: "edit", name: entry.name, ...changes })}
                    onDelete={() => setDeleting(entry.name)}
                    onHideTask={(taskId) => void review.revise({ action: "exclude", exclusion: { kind: "task", taskId } })}
                  />
                </Fragment>
              ))}
            </div>
          )}
          {data.truncated ? <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.review.truncated")}</p> : null}

          {data.replaced.length > 0 ? (
            <div className="space-y-2">
              <h4 className="text-ui-sm font-medium text-foreground">{t("settings.memory.review.replacedTitle")}</h4>
              {data.replaced.map((entry) => (
                <div key={entry.name} className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-surface px-4 py-2">
                  <span className="min-w-0 truncate text-ui-sm text-foreground">
                    {entry.name} — {entry.description}
                    {entry.supersededBy ? ` · ${t("settings.memory.review.replacedBy", { name: entry.supersededBy })}` : ""}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={review.busy}
                    data-testid={testId(TID_MEMORY_REVIEW_RESTORE, entry.name)}
                    onClick={() => void review.revise({ action: "restore", name: entry.name })}
                  >
                    {t("settings.memory.review.restore")}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <div className="space-y-2">
            <h4 className="text-ui-sm font-medium text-foreground">{t("settings.memory.review.exclusionsTitle")}</h4>
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const value = phrase.trim();
                if (value.length < 2) return;
                void review.revise({ action: "exclude", exclusion: { kind: "phrase", phrase: value } }).then((ok) => {
                  if (ok) setPhrase("");
                });
              }}
            >
              <label className="text-ui-sm text-foreground-subtle" htmlFor={TID_MEMORY_REVIEW_PHRASE_INPUT}>
                {t("settings.memory.review.neverRememberLabel")}
              </label>
              <Input
                id={TID_MEMORY_REVIEW_PHRASE_INPUT}
                data-testid={TID_MEMORY_REVIEW_PHRASE_INPUT}
                className="w-full sm:w-64"
                value={phrase}
                maxLength={100}
                placeholder={t("settings.memory.review.neverRememberPlaceholder")}
                onChange={(event) => setPhrase(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={review.busy} data-testid={TID_MEMORY_REVIEW_PHRASE_ADD}>
                {t("settings.memory.review.add")}
              </Button>
            </form>
            {data.exclusions.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.review.exclusionsEmpty")}</p>
            ) : (
              data.exclusions.map((exclusion) => (
                <div key={exclusion.id} className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-surface px-4 py-2">
                  <span className="min-w-0 truncate text-ui-sm text-foreground">{exclusion.label}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={review.busy}
                    data-testid={testId(TID_MEMORY_REVIEW_EXCLUSION_REMOVE, exclusion.id)}
                    onClick={() => void review.revise({ action: "removeExclusion", exclusionId: exclusion.id })}
                  >
                    {exclusion.kind === "deleted" ? t("settings.memory.review.allowAgain") : t("settings.memory.review.removeExclusion")}
                  </Button>
                </div>
              ))
            )}
          </div>
          <MemoryImportExportPanel data={data} projectLabel={projectLabel} workspaceId={workspaceId} busy={review.busy} revise={review.revise} />
        </>
      ) : null}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => (open ? undefined : setDeleting(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.memory.review.deleteTitle", { name: deleting ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.memory.review.deleteDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("settings.memory.review.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid={TID_MEMORY_REVIEW_DELETE_CONFIRM}
              onClick={() => {
                const name = deleting;
                setDeleting(null);
                if (name) void review.revise({ action: "delete", names: [name] });
              }}
            >
              {t("settings.memory.review.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
