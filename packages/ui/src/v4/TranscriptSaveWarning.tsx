// Persistent task-view warning (specs/transcript-save-warning.md): the transcript cannot be saved.
// Renders from the snapshot only and has no dismiss action.
import { memo } from "react";
import { TriangleAlert } from "lucide-react";
import type { TranscriptSaveSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const TranscriptSaveWarning = memo(function TranscriptSaveWarning({
  transcriptSave,
}: {
  transcriptSave: TranscriptSaveSnapshotState;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div
      role="alert"
      data-testid="transcript-save-warning"
      data-transcript-save-state={transcriptSave.state}
      className="mb-3 flex w-full shrink-0 items-start gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {intl.formatMessage({ id: `transcriptSave.${transcriptSave.state}.title` })}
        </p>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: `transcriptSave.${transcriptSave.state}.body` })}
        </p>
        {transcriptSave.reason ? (
          <p className="break-words text-ui-sm text-foreground-subtle" data-testid="transcript-save-reason">
            {intl.formatMessage({ id: "transcriptSave.reason" }, { reason: transcriptSave.reason })}
          </p>
        ) : null}
      </div>
    </div>
  );
});
