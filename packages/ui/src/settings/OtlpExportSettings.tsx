// Settings → Diagnostics → OpenTelemetry export (row 3129; specs/task-run-trace-export.md,
// "Optional OTLP HTTP export"): the user's own OTLP/HTTP receivers, off by default. Header values go
// to the Host credential store; Test sends an empty export and Send diagnostics now sends only the
// redacted aggregate data the support bundle already allows. Nothing happens without a click.
import { useCallback, useEffect, useState } from "react";
import {
  OTLP_EXPORT_MAX_ENDPOINTS,
  type OtlpExportSettingsView,
  type OtlpExportTestResult,
} from "@orvlet/shared/otlp-export";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { OtlpExportEndpointEditor } from "@/settings/OtlpExportEndpointEditor.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import {
  draftKey,
  toDrafts,
  type EndpointDraft,
  type HeaderDraft,
} from "@/settings/otlpExportSettingsModel.js";

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function OtlpExportSettings() {
  const services = useServices();
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const systemService = services.systemService;
  const available =
    typeof systemService.getOtlpExportSettings === "function" &&
    typeof systemService.saveOtlpExportSettings === "function" &&
    typeof systemService.testOtlpExportEndpoint === "function" &&
    typeof systemService.exportOtlpDiagnostics === "function";
  const [enabled, setEnabled] = useState(false);
  const [settingsPath, setSettingsPath] = useState("");
  const [endpoints, setEndpoints] = useState<EndpointDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const applyView = useCallback((view: OtlpExportSettingsView) => {
    setEnabled(view.enabled);
    setSettingsPath(view.settingsPath);
    setEndpoints(toDrafts(view));
  }, []);

  useEffect(() => {
    if (!available) {
      setLoading(false);
      return;
    }
    let active = true;
    void systemService.getOtlpExportSettings!()
      .then((view) => {
        if (active) applyView(view);
      })
      .catch((error: unknown) => {
        if (!active) return;
        logger.warn("[otlp-export] reading settings failed", messageForError(error));
        setProblem(intl.formatMessage({ id: "settings.diagnostics.otlp.readProblem" }));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applyView, available, intl, systemService]);

  if (!available) return null;

  const updateEndpoint = (index: number, update: Partial<EndpointDraft>) => {
    setEndpoints((current) =>
      current.map((endpoint, candidate) =>
        candidate === index ? { ...endpoint, ...update } : endpoint,
      ),
    );
  };

  const updateHeader = (
    endpointIndex: number,
    headerIndex: number,
    update: Partial<HeaderDraft>,
  ) => {
    setEndpoints((current) =>
      current.map((endpoint, candidate) =>
        candidate === endpointIndex
          ? {
              ...endpoint,
              headers: endpoint.headers.map((header, headerCandidate) =>
                headerCandidate === headerIndex ? { ...header, ...update } : header,
              ),
            }
          : endpoint,
      ),
    );
  };

  const save = async (): Promise<OtlpExportSettingsView | null> => {
    setBusy(true);
    setProblem(null);
    try {
      const view = await systemService.saveOtlpExportSettings!({
        enabled,
        endpoints: endpoints.map((endpoint) => ({
          ...(endpoint.id ? { id: endpoint.id } : {}),
          signal: endpoint.signal,
          url: endpoint.url,
          headers: endpoint.headers.map((header) => ({
            name: header.name,
            ...(header.value ? { value: header.value } : {}),
          })),
        })),
      });
      applyView(view);
      setStatus(t("settings.diagnostics.otlp.saved"));
      return view;
    } catch (error) {
      setProblem(messageForError(error));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const test = async (index: number) => {
    if (!enabled) return;
    setStatus(null);
    setProblem(null);
    const saved = await save();
    if (!saved) return;
    const endpointId = saved.endpoints[index]?.id;
    if (!endpointId) {
      setProblem(t("settings.diagnostics.otlp.saveBeforeTest"));
      return;
    }
    setBusy(true);
    try {
      const result: OtlpExportTestResult = await systemService.testOtlpExportEndpoint!({
        endpointId,
      });
      if (result.status === "ok")
        setStatus(t("settings.diagnostics.otlp.testPassed", { signal: result.signal }));
      else setProblem(result.problem);
    } catch (error) {
      setProblem(messageForError(error));
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    setStatus(null);
    setProblem(null);
    const saved = await save();
    if (!saved) return;
    if (!saved.enabled) {
      setProblem(t("settings.diagnostics.otlp.enableBeforeSend"));
      return;
    }
    setBusy(true);
    try {
      const usage = await services.usageStatsService.getAppUsageSnapshot({ range: "30d" });
      const result = await systemService.exportOtlpDiagnostics!({ usage });
      if (result.ok) {
        setStatus(
          t("settings.diagnostics.otlp.sent", {
            spans: result.spanCount,
            spanLabel: t(
              result.spanCount === 1
                ? "settings.diagnostics.otlp.span.one"
                : "settings.diagnostics.otlp.span.other",
            ),
            metrics: result.metricCount,
            metricLabel: t(
              result.metricCount === 1
                ? "settings.diagnostics.otlp.metricPoint.one"
                : "settings.diagnostics.otlp.metricPoint.other",
            ),
            receivers: result.endpoints.length,
            receiverLabel: t(
              result.endpoints.length === 1
                ? "settings.diagnostics.otlp.receiver.one"
                : "settings.diagnostics.otlp.receiver.other",
            ),
          }),
        );
      } else {
        const failed = result.endpoints.filter((endpoint) => !endpoint.ok);
        setProblem(
          t("settings.diagnostics.otlp.someFailed", {
            failures: failed
              .map(
                (endpoint) =>
                  `${endpoint.signal} ${endpoint.endpointId}: ${endpoint.problem ?? "unknown error"}`,
              )
              .join("; "),
          }),
        );
      }
    } catch (error) {
      setProblem(messageForError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title={t("settings.diagnostics.otlp.title")}
      description={t("settings.diagnostics.otlp.description")}
    >
      <div className="space-y-3 px-4 py-3" data-testid="settings-otlp-export">
        <SwitchRow
          label={t("settings.diagnostics.otlp.switchLabel")}
          description={t("settings.diagnostics.otlp.switchDescription")}
          checked={enabled}
          disabled={busy || loading}
          testId="settings-otlp-enabled"
          onChange={setEnabled}
        />
        <p className="text-ui-sm text-foreground-subtle">
          {t("settings.diagnostics.otlp.privacyNote")}
        </p>
        {endpoints.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="settings-otlp-empty">
            {t("settings.diagnostics.otlp.empty")}
          </p>
        ) : null}
        {endpoints.map((endpoint, index) => (
          <OtlpExportEndpointEditor
            key={endpoint.key}
            endpoint={endpoint}
            index={index}
            busy={busy}
            enabled={enabled}
            onUpdateEndpoint={updateEndpoint}
            onUpdateHeader={updateHeader}
            onTest={(candidate) => void test(candidate)}
            onRemove={(candidate) =>
              setEndpoints((current) =>
                current.filter((_, endpointIndex) => endpointIndex !== candidate),
              )
            }
          />
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="lg"
            variant="outline"
            disabled={busy || loading || endpoints.length >= OTLP_EXPORT_MAX_ENDPOINTS}
            data-testid="settings-otlp-add-endpoint"
            onClick={() =>
              setEndpoints((current) => [
                ...current,
                { key: draftKey(), signal: "traces", url: "", headers: [] },
              ])
            }
          >
            {t("settings.diagnostics.otlp.addEndpoint")}
          </Button>
          <Button
            type="button"
            size="lg"
            variant="outline"
            disabled={busy || loading}
            data-testid="settings-otlp-save"
            onClick={() => void save()}
          >
            {t("settings.diagnostics.otlp.save")}
          </Button>
          <Button
            type="button"
            size="lg"
            variant="outline"
            disabled={busy || loading || !enabled}
            data-testid="settings-otlp-send"
            onClick={() => void send()}
          >
            {t("settings.diagnostics.otlp.send")}
          </Button>
        </div>
        {status ? (
          <p
            className="text-ui-base text-foreground-subtle"
            role="status"
            data-testid="settings-otlp-status"
          >
            {status}
          </p>
        ) : null}
        {problem ? (
          <p
            className="text-ui-base text-destructive"
            role="alert"
            data-testid="settings-otlp-problem"
          >
            {problem}
          </p>
        ) : null}
        {settingsPath ? (
          <p className="break-all font-mono text-ui-xs text-foreground-subtlest">
            {t("settings.diagnostics.otlp.settingsFile", { path: settingsPath })}
          </p>
        ) : null}
        <p className="text-ui-sm text-foreground-subtle">
          {t("settings.diagnostics.otlp.testNote")}
        </p>
      </div>
    </SettingsSubsection>
  );
}
