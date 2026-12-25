import { useMemo, useState } from "react";
import { DOT_ITEM_MAX_LENGTH, DOT_PREFERENCES_BUDGET, selectDotPreferences } from "@orvlet/shared";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import type { DotState } from "@/hooks/useDot.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { logger } from "@/logger.js";
import { formatDateTime } from "@/settings/automationFormat.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { describeRunStatus, describeRunTrigger, isRunInProgress } from "./dotSectionModel.js";
import { dotWorkReports } from "./dotWorkReports.js";
import { DotWorkReportsList } from "./DotWorkReportsList.js";
import { DotLiveWorkList } from "./DotLiveWorkList.js";
import { DotEditions } from "./DotEditions.js";
import { DotFollowUpForm, DotFollowUpList } from "./DotFollowUps.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";

const DOT_TASK_REPORT_RECENT_MS = 30 * 24 * 60 * 60 * 1_000;

async function attempt(action: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await action();
    if (success) toast(success);
    return true;
  } catch (error) {
    logger.warn("[dots] activity action failed", { error: error instanceof Error ? error.message : String(error) });
    toast(error instanceof Error ? error.message : "That did not work.", { variant: "warning" });
    return false;
  }
}

/**
 * Settings → Bot → Activity (specs/dots.md): the research runs with Open and Stop, Run now,
 * Pause and Resume, and feedback that becomes the bot's preferences.
 */
export function DotActivity({ dot, onCreateTask }: { dot: DotState; onCreateTask?: (request?: CreateTaskRequest) => void }) {
  const projects = useAgentManagerProjects("No project");
  const { groups: taskGroups } = useAgentManagerData(projects, { recentMs: DOT_TASK_REPORT_RECENT_MS });
  const taskReports = useMemo(() => dotWorkReports(taskGroups), [taskGroups]);
  const view = dot.view!;
  const settings = view.settings!;
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [followUpFor, setFollowUpFor] = useState<string | null>(null);
  const blocked = Boolean(view.error) || busy;
  const act = async (action: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    const ok = await attempt(action, success);
    setBusy(false);
    return ok;
  };
  const dropped = selectDotPreferences(settings.preferences).dropped;
  const droppedIds = new Set(dropped.map((preference) => preference.id));
  const canRun = settings.enabled && !settings.paused && settings.research.enabled && !view.research.missing;
  const next = view.research.nextRunAt && view.research.scheduled ? `Next run: ${formatDateTime(view.research.nextRunAt)}.` : "";

  return (
    <SettingsSubsection title="Activity" description={`What your bot did in the background. ${next}`.trim()}>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          data-testid="settings-dot-pause"
          disabled={blocked}
          onClick={() =>
            void act(
              () => dot.run((service) => service.setPaused({ paused: !settings.paused })),
              settings.paused ? `${settings.name} resumed.` : `${settings.name} is paused.`,
            )
          }
        >
          {settings.paused ? "Resume" : "Pause"}
        </Button>
        <Button
          variant="outline"
          data-testid="settings-dot-run-now"
          disabled={blocked || !canRun}
          onClick={() => void act(() => dot.run((service) => service.runResearchNow()), "Research run started.")}
        >
          Run now
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Pause and Resume apply to proactive research. They do not pause running Bot tasks.
      </p>
      {dot.activity.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-dot-activity-empty">
          No research runs yet.
        </p>
      ) : (
        <SettingsGroupCard>
          <ul aria-label="Research runs" data-testid="settings-dot-activity">
            {dot.activity.slice(0, 20).map((entry) => (
              <li key={entry.runId} className="border-b border-border last:border-b-0">
                <SettingsRow
                  label={`${describeRunStatus(entry)} · ${formatDateTime(entry.createdAt)}`}
                  description={entry.error ? `${describeRunTrigger(entry)}. ${entry.error}` : describeRunTrigger(entry)}
                  control={
                    <div className="flex gap-2">
                      {entry.taskId ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => requestOpenTaskForApproval({ taskId: entry.taskId!, workspacePath: view.researchWorkspacePath, openWorkspaceIfMissing: true })}
                        >
                          Open
                        </Button>
                      ) : null}
                      {entry.taskId && entry.outcome === "succeeded" && canRun ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={blocked}
                          data-testid="settings-dot-follow-up-open-form"
                          onClick={() => setFollowUpFor(followUpFor === entry.taskId ? null : entry.taskId!)}
                        >
                          Follow up
                        </Button>
                      ) : null}
                      {entry.taskId && isRunInProgress(entry) ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={blocked}
                          onClick={() => void act(() => dot.run((service) => service.stopRun({ taskId: entry.taskId! })), "Stopped.")}
                        >
                          Stop
                        </Button>
                      ) : null}
                    </div>
                  }
                />
                {followUpFor && followUpFor === entry.taskId ? (
                  <DotFollowUpForm dot={dot} act={act} taskId={followUpFor} onDone={() => setFollowUpFor(null)} />
                ) : null}
              </li>
            ))}
          </ul>
        </SettingsGroupCard>
      )}
      <p className="text-ui-sm text-foreground-subtle">To redirect a research run, open its task and write in it.</p>
      <DotFollowUpList dot={dot} act={act} blocked={blocked} />
      <DotEditions dot={dot} act={act} blocked={blocked} {...(onCreateTask ? { onCreateTask } : {})} />

      <div className="space-y-2" data-testid="settings-dot-work">
        <h4 className="text-ui-base font-medium text-foreground">Bot tasks</h4>
        <p className="text-ui-sm text-foreground-subtle">
          Recent tasks started with {settings.name} across the local projects open in this window. Finished reports stay here for 30 days.
          Open a task to continue or redirect its main agent.
        </p>
        <DotWorkReportsList reports={taskReports} />
        <DotLiveWorkList reports={taskReports} />
      </div>

      <div className="space-y-2">
        <h4 className="text-ui-base font-medium text-foreground">Feedback</h4>
        <p className="text-ui-sm text-foreground-subtle">
          {`Tell ${settings.name} what to do differently. It keeps each note as a preference for new tasks and research runs.`}
        </p>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const text = feedback.trim();
            if (!text) return;
            void act(() => dot.run((service) => service.addFeedback({ text })), "Feedback kept.").then((ok) => {
              if (ok) setFeedback("");
            });
          }}
        >
          <Input
            value={feedback}
            maxLength={DOT_ITEM_MAX_LENGTH}
            disabled={blocked}
            aria-label="Feedback for your bot"
            data-testid="settings-dot-feedback"
            placeholder="For example: cite file paths with line numbers"
            onChange={(event) => setFeedback(event.target.value)}
          />
          <Button type="submit" disabled={blocked || !feedback.trim()} data-testid="settings-dot-feedback-save">
            Keep
          </Button>
        </form>
        {dropped.length > 0 ? (
          <p className="text-ui-sm text-warning" data-testid="settings-dot-preferences-dropped">
            {`${dropped.length} older ${dropped.length === 1 ? "preference is" : "preferences are"} not used: only the newest that fit in ${DOT_PREFERENCES_BUDGET} characters are. Remove some to use the others.`}
          </p>
        ) : null}
        {settings.preferences.length > 0 ? (
          <ul className="space-y-1" aria-label="Preferences" data-testid="settings-dot-preferences">
            {settings.preferences.map((preference) => (
              <li key={preference.id} className="flex items-center justify-between gap-2 text-ui-base text-foreground">
                <span className={droppedIds.has(preference.id) ? "min-w-0 break-words text-foreground-subtle line-through" : "min-w-0 break-words"}>
                  {preference.text}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={blocked}
                  aria-label={`Remove preference: ${preference.text}`}
                  onClick={() => void act(() => dot.run((service) => service.removePreference({ id: preference.id })))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
