// While the companion pet is on (specs/companion-pet-overlay.md), reports this main window's task
// counts and the task the pet should open to Main, when they change (at most every 500 ms). Renders
// nothing and sends nothing while the pet is off.
import { useEffect, useMemo, useRef, useState } from "react";
import { buildCompanionReport, type CompanionTaskLike } from "@orvlet/shared/companion-pet";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";

const REPORT_DELAY_MS = 500;

function ActiveReporter() {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const { groups, now } = useAgentManagerData(projects);
  const untitled = intl.formatMessage({ id: "agentManager.untitled" });
  const lastSent = useRef<string | null>(null);
  const report = useMemo(() => {
    const tasks: CompanionTaskLike[] = groups.flatMap((group) =>
      group.entries.map((entry) => ({
        taskId: entry.taskId,
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
        title: entry.title || untitled,
        status: entry.status,
        lastActivityAt: entry.lastActivityAt,
        ...(entry.lastReply ? { lastReply: entry.lastReply } : {}),
      })),
    );
    return buildCompanionReport(tasks, now);
  }, [groups, now, untitled]);

  useEffect(() => {
    const { at: _at, ...comparable } = report;
    const serialized = JSON.stringify(comparable);
    if (serialized === lastSent.current) return undefined;
    const timer = setTimeout(() => {
      lastSent.current = serialized;
      platform?.reportCompanionPet?.(report);
    }, REPORT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [platform, report]);

  return null;
}

export function CompanionPetReporter() {
  const { settings } = useSettings();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // The hardware buddy shows the same state (specs/ble-hardware-buddy.md).
  const wanted = settings?.companionPetEnabled === true || settings?.bleBuddyEnabled === true;
  if (!mounted || isTaskWindow() || !wanted) return null;
  return <ActiveReporter />;
}
