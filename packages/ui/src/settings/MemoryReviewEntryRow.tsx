// One memory in Settings → Memory → Review memories (specs/memory-review-corrections.md): its
// summary, time label, source trace and status, with Edit, Delete and "Hide this task's memories".
import { useState } from "react";
import type { OrvletMemoryReviewEntry } from "@orvlet/shared";
import { testId } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const TID_MEMORY_REVIEW_ENTRY = "settings-memory-review-entry";
export const TID_MEMORY_REVIEW_EDIT = "settings-memory-review-edit";
export const TID_MEMORY_REVIEW_SUMMARY_INPUT = "settings-memory-review-summary-input";
export const TID_MEMORY_REVIEW_TEXT_INPUT = "settings-memory-review-text-input";
export const TID_MEMORY_REVIEW_SAVE = "settings-memory-review-save";
export const TID_MEMORY_REVIEW_DELETE = "settings-memory-review-delete";
export const TID_MEMORY_REVIEW_HIDE_TASK = "settings-memory-review-hide-task";

function shortTask(taskId: string): string {
  return taskId.length > 12 ? `${taskId.slice(0, 12)}…` : taskId;
}

export function MemoryReviewEntryRow({
  entry,
  busy,
  onSave,
  onDelete,
  onHideTask,
}: {
  entry: OrvletMemoryReviewEntry;
  busy: boolean;
  onSave: (input: { description?: string; body?: string }) => Promise<boolean>;
  onDelete: () => void;
  onHideTask: (taskId: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const [editing, setEditing] = useState(false);
  const [summary, setSummary] = useState(entry.description);
  const [text, setText] = useState(entry.body);
  const source =
    entry.author === "user"
      ? t("settings.memory.review.source.user")
      : entry.originTaskId
        ? t("settings.memory.review.source.agent", { task: shortTask(entry.originTaskId) })
        : t("settings.memory.review.source.agentNoTask");
  const trace = [
    source,
    t("settings.memory.review.updated", { date: new Date(entry.updatedAt).toISOString().slice(0, 10) }),
    entry.mergedFrom.length
      ? t("settings.memory.review.mergedFrom", {
          sources: entry.mergedFrom
            .map((merged) => (merged.taskId ? t("settings.memory.review.mergedSource", { name: merged.name, task: shortTask(merged.taskId) }) : merged.name))
            .join(", "),
        })
      : undefined,
    entry.supersedes.length ? t("settings.memory.review.replaces", { names: entry.supersedes.join(", ") }) : undefined,
  ].filter((part): part is string => part !== undefined);

  const save = async () => {
    const description = summary.trim();
    const body = text.trim();
    const changes = {
      ...(description && description !== entry.description ? { description } : {}),
      ...(body && body !== entry.body ? { body } : {}),
    };
    if (Object.keys(changes).length === 0) {
      setEditing(false);
      return;
    }
    if (await onSave(changes)) setEditing(false);
  };

  return (
    <div data-testid={testId(TID_MEMORY_REVIEW_ENTRY, entry.name)} className="space-y-2 px-4 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate text-ui-base font-medium text-foreground">{entry.name}</span>
        {entry.type ? <Badge variant="outline">{entry.type}</Badge> : null}
        {entry.pinned ? <Badge variant="secondary">{t("settings.memory.review.pinned")}</Badge> : null}
        {entry.event ? <Badge variant={entry.event.state === "past" ? "outline" : "secondary"}>{entry.event.label}</Badge> : null}
        {entry.editedByUser ? <Badge variant="outline">{t("settings.memory.review.edited")}</Badge> : null}
        {entry.hiddenBy ? <Badge variant="destructive">{t("settings.memory.review.hidden", { reason: entry.hiddenBy.label })}</Badge> : null}
        {entry.contradictedBy ? (
          <Badge variant="destructive">{t("settings.memory.review.contradicted", { name: entry.contradictedBy })}</Badge>
        ) : null}
      </div>
      {editing ? (
        <div className="space-y-2">
          <label className="block space-y-1 text-ui-sm text-foreground-subtle">
            <span>{t("settings.memory.review.summaryLabel")}</span>
            <Input
              data-testid={testId(TID_MEMORY_REVIEW_SUMMARY_INPUT, entry.name)}
              value={summary}
              maxLength={300}
              onChange={(event) => setSummary(event.target.value)}
            />
          </label>
          <label className="block space-y-1 text-ui-sm text-foreground-subtle">
            <span>{t("settings.memory.review.textLabel")}</span>
            <Textarea
              data-testid={testId(TID_MEMORY_REVIEW_TEXT_INPUT, entry.name)}
              value={text}
              rows={4}
              maxLength={16_000}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
        </div>
      ) : (
        <p className="text-ui-base text-foreground">{entry.description}</p>
      )}
      <p className="text-ui-sm text-foreground-subtle">{trace.join(" · ")}</p>
      <div className="flex flex-wrap gap-2">
        {editing ? (
          <>
            <Button size="sm" disabled={busy} data-testid={testId(TID_MEMORY_REVIEW_SAVE, entry.name)} onClick={() => void save()}>
              {t("settings.memory.review.save")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t("settings.memory.review.cancel")}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid={testId(TID_MEMORY_REVIEW_EDIT, entry.name)}
            onClick={() => {
              setSummary(entry.description);
              setText(entry.body);
              setEditing(true);
            }}
          >
            {t("settings.memory.review.edit")}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy} data-testid={testId(TID_MEMORY_REVIEW_DELETE, entry.name)} onClick={onDelete}>
          {t("settings.memory.review.delete")}
        </Button>
        {entry.originTaskId && entry.status === "shown" ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid={testId(TID_MEMORY_REVIEW_HIDE_TASK, entry.name)}
            onClick={() => onHideTask(entry.originTaskId!)}
          >
            {t("settings.memory.review.hideTask")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
