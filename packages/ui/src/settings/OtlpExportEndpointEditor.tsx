// One saved receiver endpoint in Settings → Diagnostics → OpenTelemetry export (row 3129).
import type { OtlpExportSignal } from "@orvlet/shared/otlp-export";
import { OTLP_EXPORT_MAX_HEADERS } from "@orvlet/shared/otlp-export";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import type { EndpointDraft, HeaderDraft } from "@/settings/otlpExportSettingsModel.js";

export function OtlpExportEndpointEditor({
  endpoint,
  index,
  busy,
  enabled,
  onUpdateEndpoint,
  onUpdateHeader,
  onTest,
  onRemove,
}: {
  endpoint: EndpointDraft;
  index: number;
  busy: boolean;
  /** The master switch; a disabled exporter cannot send a Test request. */
  enabled: boolean;
  onUpdateEndpoint: (index: number, update: Partial<EndpointDraft>) => void;
  onUpdateHeader: (
    endpointIndex: number,
    headerIndex: number,
    update: Partial<HeaderDraft>,
  ) => void;
  onTest: (index: number) => void;
  onRemove: (index: number) => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  return (
    <div
      className="space-y-2 rounded-md border border-border p-3"
      data-testid="settings-otlp-endpoint"
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <p className="text-ui-sm text-foreground-subtle">
            {t("settings.diagnostics.otlp.signal")}
          </p>
          <Select
            value={endpoint.signal}
            disabled={busy}
            onValueChange={(value) =>
              onUpdateEndpoint(index, { signal: value as OtlpExportSignal })
            }
          >
            <SelectTrigger
              size="lg"
              aria-label={t("settings.diagnostics.otlp.signal")}
              className="w-32"
              data-testid="settings-otlp-endpoint-signal"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="traces">{t("settings.diagnostics.otlp.traces")}</SelectItem>
              <SelectItem value="metrics">{t("settings.diagnostics.otlp.metrics")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-72 flex-1 space-y-1">
          <p className="text-ui-sm text-foreground-subtle">
            {t("settings.diagnostics.otlp.endpoint")}
          </p>
          <Input
            value={endpoint.url}
            disabled={busy}
            placeholder={t(
              endpoint.signal === "traces"
                ? "settings.diagnostics.otlp.endpointPlaceholderTraces"
                : "settings.diagnostics.otlp.endpointPlaceholderMetrics",
            )}
            aria-label={t("settings.diagnostics.otlp.endpointAria", {
              signal: endpoint.signal,
            })}
            data-testid="settings-otlp-endpoint-url"
            onChange={(event) => onUpdateEndpoint(index, { url: event.target.value })}
          />
        </div>
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || !endpoint.id || !enabled}
          data-testid="settings-otlp-test"
          onClick={() => onTest(index)}
        >
          {t("settings.diagnostics.otlp.test")}
        </Button>
        <Button
          type="button"
          size="lg"
          variant="ghost"
          disabled={busy}
          data-testid="settings-otlp-remove-endpoint"
          onClick={() => onRemove(index)}
        >
          {t("settings.diagnostics.otlp.remove")}
        </Button>
      </div>
      <div className="space-y-2">
        {endpoint.headers.map((header, headerIndex) => (
          <div key={`${endpoint.key}-${headerIndex}`} className="flex flex-wrap items-center gap-2">
            <Input
              value={header.name}
              disabled={busy}
              placeholder={t("settings.diagnostics.otlp.authorization")}
              aria-label={t("settings.diagnostics.otlp.headerName")}
              className="w-52"
              data-testid="settings-otlp-header-name"
              onChange={(event) => onUpdateHeader(index, headerIndex, { name: event.target.value })}
            />
            <Input
              value={header.value}
              disabled={busy}
              type="password"
              placeholder={t(
                header.hasValue
                  ? "settings.diagnostics.otlp.headerPlaceholderSaved"
                  : "settings.diagnostics.otlp.headerValue",
              )}
              aria-label={t("settings.diagnostics.otlp.headerValue")}
              className="min-w-64 flex-1"
              data-testid="settings-otlp-header-value"
              onChange={(event) =>
                onUpdateHeader(index, headerIndex, { value: event.target.value })
              }
            />
            <Button
              type="button"
              size="lg"
              variant="ghost"
              disabled={busy}
              data-testid="settings-otlp-remove-header"
              onClick={() =>
                onUpdateEndpoint(index, {
                  headers: endpoint.headers.filter((_, candidate) => candidate !== headerIndex),
                })
              }
            >
              {t("settings.diagnostics.otlp.removeHeader")}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || endpoint.headers.length >= OTLP_EXPORT_MAX_HEADERS}
          data-testid="settings-otlp-add-header"
          onClick={() =>
            onUpdateEndpoint(index, {
              headers: [...endpoint.headers, { name: "Authorization", value: "", hasValue: false }],
            })
          }
        >
          {t("settings.diagnostics.otlp.addHeader")}
        </Button>
      </div>
    </div>
  );
}
