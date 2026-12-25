/**
 * The format radio group of the Export dialog (specs/conversation-export.md). One button per format;
 * the read-only snapshot (row 1825) sits next to the ordinary web page.
 */
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { ExportFormat } from "@/lib/taskBundleExport.js";

const FORMATS = ["html", "viewer", "snapshot", "markdown", "json", "bundle", "otlp-json"] as const;

export function ConversationExportFormatPicker({
  format,
  onChange,
}: {
  format: ExportFormat;
  onChange: (format: ExportFormat) => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div
      role="radiogroup"
      aria-label={intl.formatMessage({ id: "conversationExport.format" })}
      className="flex flex-wrap gap-2"
    >
      {FORMATS.map((value) => (
        <Button
          key={value}
          type="button"
          role="radio"
          aria-checked={format === value}
          data-testid={`conversation-export-format-${value}`}
          variant={format === value ? "secondary" : "ghost"}
          onClick={() => onChange(value)}
        >
          {format === value ? <Check className="size-4" aria-hidden="true" /> : null}
          {intl.formatMessage({
            id: value === "otlp-json" ? "conversationExport.format.otlpJson" : `conversationExport.format.${value}`,
          })}
        </Button>
      ))}
    </div>
  );
}
