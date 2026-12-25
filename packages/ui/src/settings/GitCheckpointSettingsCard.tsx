// Settings → Command sandbox: "Git step checkpoints" (specs/trajectory-time-travel-row3408.md, "Turning
// checkpoints off"): one switch for every project, one for the active project. Stored in the same
// user-level file as "Format after edits", which the agent reads before each capture.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AutoFormatSettingsUpdate, AutoFormatSettingsView } from "@orvlet/shared/auto-format";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export const TID_SETTINGS_GIT_CHECKPOINTS_ALL = "settings-git-checkpoints-all-switch";
export const TID_SETTINGS_GIT_CHECKPOINTS_PROJECT = "settings-git-checkpoints-project-switch";

export function GitCheckpointSettingsCard({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: string;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const path = workspacePurpose === "conversation" ? undefined : workspacePath?.trim() || undefined;
  const identity = workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(path ?? null, undefined, identity ?? null);
  const systemService = resolution.services.systemService;
  const available =
    typeof systemService.getAutoFormatSettings === "function" && typeof systemService.setAutoFormatSettings === "function";
  const [view, setView] = useState<AutoFormatSettingsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);

  const request = useCallback(
    () => ({ ...(path ? { workspacePath: path } : {}), ...(identity ? { workspaceIdentity: identity } : {}) }),
    [identity, path],
  );

  useEffect(() => {
    if (!resolution.rpcReady || !available) {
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
        logger.warn("[git-checkpoints] could not read the setting", cause);
        if (versionRef.current === version) setError("settings.gitCheckpoints.readFailed");
      });
  }, [available, request, resolution.rpcReady, systemService]);

  if (!available) return null;

  const save = async (update: Omit<AutoFormatSettingsUpdate, "workspacePath" | "workspaceIdentity">) => {
    setBusy(true);
    setError(null);
    try {
      setView(await systemService.setAutoFormatSettings!({ ...request(), ...update }));
    } catch (cause) {
      logger.warn("[git-checkpoints] could not save the setting", cause);
      setError("settings.gitCheckpoints.saveFailed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection title={t("settings.gitCheckpoints.title")} description={t("settings.gitCheckpoints.description")}>
      <SwitchRow
        label={t("settings.gitCheckpoints.all")}
        description={error ? t(error) : (view?.error ?? t("settings.gitCheckpoints.allDescription"))}
        checked={view?.gitCheckpointsAllProjects === true}
        disabled={busy || !view || Boolean(view.error)}
        testId={TID_SETTINGS_GIT_CHECKPOINTS_ALL}
        onChange={(checked) => void save({ gitCheckpointsAllProjects: checked })}
      />
      {path ? (
        <SwitchRow
          label={t("settings.gitCheckpoints.project")}
          description={view?.key ?? path}
          checked={view?.gitCheckpoints === true}
          disabled={busy || !view || Boolean(view.error) || view.gitCheckpointsAllProjects !== true}
          testId={TID_SETTINGS_GIT_CHECKPOINTS_PROJECT}
          onChange={(checked) => void save({ gitCheckpoints: checked })}
        />
      ) : null}
    </SettingsSubsection>
  );
}
