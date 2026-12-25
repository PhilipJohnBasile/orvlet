// One row per import item (specs/cross-editor-compatibility.md, "Import surface"): status, detail,
// conflict, the checkbox for applicable items before applying, and the per-item outcome after.
import { TriangleAlert } from "lucide-react";
import type { CrossEditorImportItem } from "@orvlet/shared/cross-editor-import";
import { STATUS_LABELS } from "./crossEditorImportOptions.js";

export interface CrossEditorApplyOutcome {
  ok: boolean;
  message?: string;
}

export function CrossEditorImportItemList({
  items,
  checked,
  outcomes,
  onCheckedChange,
}: {
  items: readonly CrossEditorImportItem[];
  checked: Readonly<Record<string, boolean>>;
  outcomes: Readonly<Record<string, CrossEditorApplyOutcome>> | null;
  onCheckedChange: (id: string, value: boolean) => void;
}) {
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => {
        const outcome = outcomes?.[item.id];
        return (
          <li
            key={item.id}
            className="flex items-start gap-2 rounded-md border border-border bg-card px-2 py-1.5"
            data-testid="cross-editor-import-item"
            data-item-status={item.status}
          >
            {item.applicable && !outcomes ? (
              <input
                type="checkbox"
                className="mt-1"
                checked={Boolean(checked[item.id])}
                onChange={(event) => onCheckedChange(item.id, event.target.checked)}
                aria-label={`Import ${item.label}`}
              />
            ) : null}
            <span className="min-w-0 flex-1">
              <span className="block text-ui-sm font-medium text-foreground">
                {item.label} <span className="text-foreground-subtle">· {STATUS_LABELS[item.status]}</span>
              </span>
              <span className="block text-ui-sm text-foreground-subtle">{item.detail}</span>
              {item.conflict ? (
                <span className="flex items-start gap-1 text-ui-sm text-warning">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  {item.conflict}
                </span>
              ) : null}
              {outcome ? (
                <span
                  className={`block text-ui-sm ${outcome.ok ? "text-foreground-subtle" : "text-destructive"}`}
                  data-testid="cross-editor-import-outcome"
                >
                  {outcome.ok ? (outcome.message ?? "Saved.") : `Not saved: ${outcome.message ?? "unknown error"}`}
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
