import { AlertTriangle } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatUsageErrorMessage } from "@/lib/usageErrorCopy.js";

export function UsageStatsErrorNotice() {
  const { intl } = useOrvletIntl();

  return (
    // Inline notice without a border or background container, so it does not read as a standalone error bar.
    <div className="flex w-fit min-w-0 items-center gap-1.5 text-ui-base">
      <AlertTriangle className="size-3 shrink-0 text-destructive" />
      <span className="min-w-0 truncate whitespace-nowrap text-destructive">
        {formatUsageErrorMessage(intl)}
      </span>
    </div>
  );
}
