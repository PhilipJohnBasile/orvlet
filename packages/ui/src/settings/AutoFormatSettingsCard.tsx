// Settings → Command sandbox: "Format after edits" (specs/auto-format.md) and "Security guidance after
// edits" (specs/live-security-guidance.md) for the active project.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AutoFormatSettingsView } from "@orvlet/shared/auto-format";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export const TID_SETTINGS_AUTO_FORMAT_SWITCH = "settings-auto-format-switch";
export const TID_SETTINGS_SECURITY_GUIDANCE_SWITCH = "settings-security-guidance-switch";

export function AutoFormatSettingsCard({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: string;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const path = workspacePurpose === "conversation" ? undefined : workspacePath?.trim() || undefined;
  const identity = workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(path ?? null, undefined, identity ?? null);
  const systemService = resolution.services.systemService;
  const available =
    typeof systemService.getAutoFormatSettings === "function" &&
    typeof systemService.setAutoFormatSettings === "function";
  const [view, setView] = useState<AutoFormatSettingsView | null>(null);
  const [busy, setBusy] = useState(false);
  /** Message id of the last read or save failure. */
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);

  const request = useCallback(
    () => ({ ...(path ? { workspacePath: path } : {}), ...(identity ? { workspaceIdentity: identity } : {}) }),
    [identity, path],
  );

  useEffect(() => {
    if (!resolution.rpcReady || !path || !available) {
      setView(null);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    systemService.getAutoFormatSettings!(request())
      .then((next) => {
        if (versionRef.current === version) setView(next);
      })
      .catch((cause: unknown) => {
        logger.warn("[auto-format] could not read the setting", cause);
        if (versionRef.current === version) setError("settings.autoFormat.readFailed");
      });
  }, [available, path, request, resolution.rpcReady, systemService]);

  if (!available) return null;
  if (!path) {
    return (
      <div className="min-w-0 space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">{t("settings.autoFormat.title")}</h3>
        <p className="text-ui-base leading-6 text-foreground-subtle">{t("settings.autoFormat.noProject")}</p>
      </div>
    );
  }

  return (
    <SettingsSubsection title={t("settings.autoFormat.title")} description={t("settings.autoFormat.description")}>
      <SwitchRow
        label={t("settings.autoFormat.switch")}
        description={error ? t(error) : (view?.error ?? view?.key ?? path)}
        checked={view?.enabled === true}
        disabled={busy || !view || Boolean(view.error)}
        testId={TID_SETTINGS_AUTO_FORMAT_SWITCH}
        onChange={async (checked) => {
          setBusy(true);
          setError(null);
          try {
            setView(await systemService.setAutoFormatSettings!({ ...request(), enabled: checked }));
          } catch (cause) {
            logger.warn("[auto-format] could not save the setting", cause);
            setError("settings.autoFormat.saveFailed");
          } finally {
            setBusy(false);
          }
        }}
      />
      <SwitchRow
        label={t("settings.securityGuidance.switch")}
        description={t("settings.securityGuidance.description")}
        checked={view?.securityGuidance === true}
        disabled={busy || !view || Boolean(view.error)}
        testId={TID_SETTINGS_SECURITY_GUIDANCE_SWITCH}
        onChange={async (checked) => {
          setBusy(true);
          setError(null);
          try {
            setView(await systemService.setAutoFormatSettings!({ ...request(), securityGuidance: checked }));
          } catch (cause) {
            logger.warn("[security-guidance] could not save the setting", cause);
            setError("settings.autoFormat.saveFailed");
          } finally {
            setBusy(false);
          }
        }}
      />
    </SettingsSubsection>
  );
}
