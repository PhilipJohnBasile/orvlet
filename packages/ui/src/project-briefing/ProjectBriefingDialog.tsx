// Catch me up (specs/project-briefing.md): the facts of the visible project since the user was last
// caught up, and on request a summary of exactly those facts by a model the user chooses.
import { useEffect, useState } from "react";
import { ClipboardCopyIcon, DownloadIcon, Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { useConfiguredModelOptions } from "@/hooks/useConfiguredModelOptions.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { ProjectBriefingFactsView } from "@/project-briefing/ProjectBriefingFactsView.js";
import { briefingExportMarkdown, useProjectBriefing } from "@/project-briefing/useProjectBriefing.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const DAY = 24 * 60 * 60 * 1000;
const PERIODS = [
  { id: "last", label: "Since my last briefing", ms: 0 },
  { id: "1d", label: "Last 24 hours", ms: DAY },
  { id: "7d", label: "Last 7 days", ms: 7 * DAY },
  { id: "30d", label: "Last 30 days", ms: 30 * DAY },
] as const;

export function ProjectBriefingDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}) {
  const services = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const platform = useOptionalPlatform();
  const theme = useOrvletStore((state) => state.theme);
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const { options } = useConfiguredModelOptions(workspacePath, remoteSessionId, workspaceIdentity);
  const [modelId, setModelId] = useState("");
  const [period, setPeriod] = useState<(typeof PERIODS)[number]["id"]>("last");
  const briefing = useProjectBriefing(services.projectBriefingService, workspacePath ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } : null);
  const { build, reset } = briefing;
  const chosen = options.find((option) => option.id === (modelId || options[0]?.id));

  useEffect(() => {
    if (!open) {
      reset();
      return;
    }
    void build({});
  }, [build, open, reset]);

  const rebuild = (next: (typeof PERIODS)[number]["id"]) => {
    setPeriod(next);
    const ms = PERIODS.find((entry) => entry.id === next)!.ms;
    void build(ms ? { since: Date.now() - ms } : {});
  };
  const summarize = () => {
    if (!chosen || !briefing.result) return;
    // Same period as the facts on screen.
    void build({ since: briefing.result.facts.since, selection: chosen.selection });
  };
  const markdown = briefing.result ? briefingExportMarkdown(briefing.result) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      toast("Copied the briefing as Markdown.");
    } catch {
      toast("The briefing could not be copied.", { variant: "warning" });
    }
  };
  const save = async () => {
    if (!platform?.saveFile) return;
    try {
      const data = new TextEncoder().encode(markdown);
      const result = await platform.saveFile({
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
        suggestedName: `briefing-${new Date().toISOString().slice(0, 10)}.md`,
      });
      if (result.canceled) return;
      if (!result.success) throw new Error(result.error ?? "save failed");
      toast("Saved the briefing.");
    } catch {
      logger.warn("[project-briefing] export failed");
      toast("The briefing could not be saved.", { variant: "warning" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-auto" data-testid="project-briefing-dialog">
        <DialogHeader>
          <DialogTitle>Catch me up</DialogTitle>
          <DialogDescription>
            What changed in this project: commits, source and documentation excerpts, branches, the open pull requests you watch and your tasks.
            The summary is written only when you ask for one.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-3 text-ui-sm">
          <label className="flex items-center gap-2 text-foreground-subtle">
            Period
            <Select value={period} disabled={briefing.busy !== null} onValueChange={(nextValue) => rebuild(nextValue as (typeof PERIODS)[number]["id"])}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Period">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {PERIODS.map((entry) => (
                <SelectItem value={entry.id} key={entry.id}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </label>
          <label className="flex items-center gap-2 text-foreground-subtle">
            Model
            <Select value={chosen?.id ?? ""} onValueChange={(nextValue) => setModelId(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Model">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {options.map((option) => (
                <SelectItem value={option.id} key={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!briefing.result || !chosen || briefing.busy !== null}
            onClick={summarize}
            data-testid="project-briefing-summarize"
          >
            {briefing.busy === "summary" ? <Loader2Icon className="animate-spin" /> : null}
            Summarize
          </Button>
        </div>
        {briefing.busy === "facts" ? <p className="text-ui-sm text-foreground-subtle">Collecting what changed…</p> : null}
        {briefing.error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {briefing.error}
          </p>
        ) : null}
        {briefing.result?.summary ? (
          <div className="rounded-xl border border-border bg-card px-4 py-3" data-testid="project-briefing-summary">
            <p className="mb-1 text-ui-xs text-foreground-subtle">Summary by {briefing.result.summary.model}</p>
            <MessageResponse className="min-w-0 break-words" theme={theme} codePreviewSettings={codePreviewSettings}>
              {briefing.result.summary.text}
            </MessageResponse>
          </div>
        ) : null}
        {briefing.result?.summaryError ? (
          <p className="text-ui-sm text-destructive">The summary could not be written: {briefing.result.summaryError}</p>
        ) : null}
        {briefing.result ? <ProjectBriefingFactsView facts={briefing.result.facts} /> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" disabled={!briefing.result} onClick={() => void copy()}>
            <ClipboardCopyIcon />
            Copy as Markdown
          </Button>
          {platform?.saveFile ? (
            <Button type="button" variant="ghost" size="sm" disabled={!briefing.result} onClick={() => void save()}>
              <DownloadIcon />
              Export Markdown…
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
