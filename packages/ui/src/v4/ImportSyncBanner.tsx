// Imported-conversation sync stopped (specs/imported-agent-chat-sync-v153-row-1395.md): the saved
// task was kept; nothing here overwrites it or grants anything.
import { memo } from "react";
import { CircleAlertIcon } from "lucide-react";
import type { ImportSyncSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const ImportSyncBanner = memo(function ImportSyncBanner({ importSync }: { importSync: ImportSyncSnapshotState }) {
  const { intl } = useOrvletIntl();
  return (
    <div
      role="status"
      data-testid="import-sync-banner"
      className="mb-3 flex w-full shrink-0 items-start gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{intl.formatMessage({ id: "importSync.cursor.title" })}</span>{" "}
        <span>{importSync.message}</span>{" "}
        <span className="text-foreground-subtle">{intl.formatMessage({ id: "importSync.cursor.kept" })}</span>
      </p>
    </div>
  );
});
