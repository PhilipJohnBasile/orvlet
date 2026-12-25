// Toggles in the browser pane menu: "Keep cookies" (row 1897) and "Auto-verify changes" (row 1820),
// specs/browser-pane-refresh-2026-10.md. Mounted inside the open menu, so state is read on open.
import { useCallback, useEffect, useMemo, useState } from "react";
import { getEnvironmentWorkspaceKey, type EnvironmentWorkspaceRef, type ProjectEnvironmentState } from "@orvlet/shared";
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isLocalEnvironmentWorkspace } from "@/environments/environmentUiModel.js";
import { logger } from "@/logger.js";

function useKeepCookies(): { available: boolean; keep: boolean; set: (next: boolean) => void } {
  const api = useOptionalPlatform()?.browserKeepCookies;
  const [keep, setKeep] = useState(true);
  useEffect(() => {
    if (!api) return undefined;
    let disposed = false;
    api.get().then((value) => !disposed && setKeep(value), (error: unknown) => logger.warn("[browser-cookies] read failed", error));
    const off = api.onChanged(setKeep);
    return () => {
      disposed = true;
      off();
    };
  }, [api]);
  const set = useCallback(
    (next: boolean) => {
      setKeep(next);
      api?.set(next).then(setKeep, (error: unknown) => logger.warn("[browser-cookies] write failed", error));
    },
    [api],
  );
  return { available: Boolean(api), keep, set };
}

function useAutoVerify(workspacePath: string | undefined, workspaceIdentity: string | undefined) {
  const service = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const ref = useMemo<EnvironmentWorkspaceRef | null>(
    () =>
      workspacePath && isLocalEnvironmentWorkspace(workspacePath, workspaceIdentity)
        ? { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) }
        : null,
    [workspaceIdentity, workspacePath],
  );
  const key = ref ? getEnvironmentWorkspaceKey(ref) : null;
  const [state, setState] = useState<{ key: string; value: ProjectEnvironmentState } | null>(null);
  useEffect(() => {
    if (!service || !ref || !key) return undefined;
    let disposed = false;
    service.getProjectEnvironment(ref).then(
      (value) => !disposed && setState({ key, value }),
      (error: unknown) => logger.warn("[auto-verify] reading the project environment failed", error),
    );
    return () => {
      disposed = true;
    };
  }, [key, ref, service]);
  const current = state && state.key === key ? state.value : null;
  const set = useCallback(
    (enabled: boolean) => {
      if (!service || !ref || !key) return;
      service.setAutoVerify({ ...ref, enabled }).then(
        (value) => setState({ key, value }),
        (error: unknown) => logger.warn("[auto-verify] saving failed", error),
      );
    },
    [key, ref, service],
  );
  return { available: Boolean(service && ref), state: current, set };
}

export function BrowserPaneMenuToggles({
  workspacePath,
  workspaceIdentity,
  showKeepCookies,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
  /** Only the shared built-in profile has the option; per-task and temporary profiles do not. */
  showKeepCookies: boolean;
}) {
  const { intl } = useOrvletIntl();
  const cookies = useKeepCookies();
  const verify = useAutoVerify(workspacePath, workspaceIdentity);
  const verifyLocked = verify.state?.autoVerifySource === "file";
  return (
    <>
      {showKeepCookies && cookies.available ? (
        <DropdownMenuCheckboxItem
          data-testid="browser-menu-keep-cookies"
          checked={cookies.keep}
          onCheckedChange={cookies.set}
        >
          <span>{intl.formatMessage({ id: "browser.menu.keepCookies" })}</span>
        </DropdownMenuCheckboxItem>
      ) : null}
      {verify.available ? (
        <DropdownMenuCheckboxItem
          data-testid="browser-menu-auto-verify"
          checked={verify.state?.autoVerify ?? true}
          disabled={!verify.state || verifyLocked}
          title={verifyLocked ? intl.formatMessage({ id: "browser.menu.autoVerifyFile" }) : undefined}
          onCheckedChange={verify.set}
        >
          <span>{intl.formatMessage({ id: "browser.menu.autoVerify" })}</span>
        </DropdownMenuCheckboxItem>
      ) : null}
    </>
  );
}
