import { useEffect, useState } from "react";
import type { ProjectPurgePlan } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_SETTINGS_PROJECT_PURGE_OPEN = "settings-project-purge-open";
export const TID_SETTINGS_PROJECT_PURGE_CONFIRM = "settings-project-purge-confirm";

export function describePurgeItem(item: ProjectPurgePlan["items"][number]): string {
  if (item.kind === "tasks") return `${item.label}: ${item.taskCount ?? 0} task(s)`;
  if (item.kind === "configEntry") return item.label;
  const kib = Math.max(1, Math.round(item.bytes / 1024));
  return `${item.label}: ${item.files} file(s), ${kib} KiB`;
}

/** Settings → Data & storage → Delete project data (specs/project-state-purge.md): list first, then confirm. */
export function ProjectStatePurgeSetting() {
  const { taskOutputService } = useServices();
  const { settings } = useSettings();
  const projects = settings?.recentProjects ?? [];
  const [project, setProject] = useState("");
  const [plan, setPlan] = useState<ProjectPurgePlan | null>(null);
  const selected = project || projects[0] || "";
  const supported = Boolean(taskOutputService?.previewProjectStatePurge && taskOutputService.purgeProjectState);

  const review = async () => {
    if (!selected || !taskOutputService?.previewProjectStatePurge) return;
    try {
      setPlan(await taskOutputService.previewProjectStatePurge({ workspacePath: selected }));
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not list the project's stored data.", { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection title="Project data">
      <SettingsRow
        label="Delete project data"
        description="Lists, then deletes, everything Orvlet stores for one project: tasks and transcripts, task files, file history and its recent-projects entry. The project's source folder and other projects are not touched."
        control={
          <div className="flex items-center gap-2">
            <Select value={selected} onValueChange={setProject}>
              <SelectTrigger aria-label="Project" className="w-64 max-w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projects.map((path) => (
                  <SelectItem key={path} value={path}>
                    {path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid={TID_SETTINGS_PROJECT_PURGE_OPEN}
              disabled={!supported || !selected}
              onClick={() => void review()}
            >
              Review…
            </Button>
          </div>
        }
      />
      <ProjectStatePurgeDialog plan={plan} onClose={() => setPlan(null)} />
    </SettingsSubsection>
  );
}

/** The list-then-confirm dialog shared by Settings and the command palette entry. */
export function ProjectStatePurgeDialog({ plan, onClose }: { plan: ProjectPurgePlan | null; onClose: () => void }) {
  const { taskOutputService } = useServices();
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setUnderstood(false), [plan?.planId]);

  const purge = async () => {
    if (!plan || !understood || !taskOutputService?.purgeProjectState) return;
    setBusy(true);
    try {
      await taskOutputService.purgeProjectState({ workspacePath: plan.workspacePath, confirmedPlanId: plan.planId });
      toast("Deleted the project's stored data. Its source folder was not touched.");
      onClose();
    } catch (error) {
      logger.warn("[project-purge] failed", error);
      toast(error instanceof Error ? error.message : "Could not delete the project's data.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const running = plan?.runningTasks ?? [];
  return (
  <Dialog open={plan !== null} onOpenChange={(open) => !open && !busy && onClose()}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Delete this project's data?</DialogTitle>
        <DialogDescription className="break-all">{plan?.workspacePath}</DialogDescription>
      </DialogHeader>
      {plan && plan.items.length === 0 ? <p>Nothing is stored for this project.</p> : null}
      <ul className="list-disc pl-5 text-ui-base" aria-label="Will be removed">
        {plan?.items.map((item) => (
          <li key={item.kind}>{describePurgeItem(item)}</li>
        ))}
      </ul>
      {running.length > 0 ? (
        <p role="alert">Stop the running tasks of this project first ({running.length} running).</p>
      ) : null}
      <label className="flex items-center gap-2 text-ui-base">
        <Checkbox checked={understood} onCheckedChange={(value) => setUnderstood(value === true)} />I understand this cannot be undone
      </label>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          data-testid={TID_SETTINGS_PROJECT_PURGE_CONFIRM}
          disabled={busy || !understood || running.length > 0 || !plan || plan.items.length === 0}
          onClick={() => void purge()}
        >
          Delete project data
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  );
}

const OPEN_EVENT = "orvlet:project-state-purge";

/** Command palette entry "Delete project data…": opens the review dialog for the active local project. */
export function requestProjectStatePurge(workspacePath: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(OPEN_EVENT, { cancelable: true, detail: { workspacePath } });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Mounted once per window; lists the project's stored data first, then offers the confirmed delete. */
export function ProjectStatePurgeHost() {
  const { taskOutputService } = useServices();
  const [plan, setPlan] = useState<ProjectPurgePlan | null>(null);
  useEffect(() => {
    const handler = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const workspacePath = (event as CustomEvent<{ workspacePath: string }>).detail.workspacePath;
      void taskOutputService?.previewProjectStatePurge?.({ workspacePath }).then(setPlan, (error: unknown) => {
        toast(error instanceof Error ? error.message : "Could not list the project's stored data.", { variant: "warning" });
      });
    };
    window.addEventListener(OPEN_EVENT, handler);
    return () => window.removeEventListener(OPEN_EVENT, handler);
  }, [taskOutputService]);
  return <ProjectStatePurgeDialog plan={plan} onClose={() => setPlan(null)} />;
}
