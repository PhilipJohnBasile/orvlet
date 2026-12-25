// While the opt-in Spotlight index is on (specs/shortcuts-and-spotlight.md), reports this window's
// recent tasks to Main, at most every two seconds and only when they changed. Renders nothing and
// sends nothing while the index is off.
import { useEffect, useMemo, useRef, useState } from "react";
import type { SpotlightState } from "@orvlet/shared/shortcuts-spotlight";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SpotlightContentReporter } from "@/spotlight/SpotlightContentReporter.js";
import { buildSpotlightReport } from "@/spotlight/spotlightReport.js";

const REPORT_DELAY_MS = 2_000;

function ActiveReporter({ includeContent }: { includeContent: boolean }) {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const { groups } = useAgentManagerData(projects);
  const untitled = intl.formatMessage({ id: "agentManager.untitled" });
  const hadTasks = useRef(new Set<string>());
  const lastSent = useRef<string | null>(null);
  const { report, projectsWithTasks } = useMemo(
    () => buildSpotlightReport(groups, untitled, hadTasks.current),
    [groups, untitled],
  );

  useEffect(() => {
    const serialized = JSON.stringify(report);
    if (serialized === lastSent.current) return undefined;
    const timer = setTimeout(() => {
      lastSent.current = serialized;
      for (const key of projectsWithTasks) hadTasks.current.add(key);
      platform?.reportSpotlightTasks?.(report);
    }, REPORT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [platform, projectsWithTasks, report]);

  return includeContent ? <SpotlightContentReporter groups={groups} /> : null;
}

export function SpotlightTaskReporter() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<SpotlightState | null>(null);

  useEffect(() => {
    if (!platform?.getSpotlightState) return undefined;
    let disposed = false;
    void platform
      .getSpotlightState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[spotlight] state read failed", error));
    const dispose = platform.onSpotlightStateChanged?.(setState);
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  return state?.enabled ? <ActiveReporter includeContent={state.includeContent === true} /> : null;
}
