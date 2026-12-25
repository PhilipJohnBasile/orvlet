// Instructions & knowledge (specs/project-knowledge.md): edit AGENTS.md and pin project files that
// every new task receives. All state lives on the local Host; this dialog holds only drafts.
import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, FilePlus2, RotateCcw, Trash2 } from "lucide-react";
import {
  estimateTokens,
  PROJECT_KNOWLEDGE_MAX_PINS,
  type PinnedKnowledgeEntry,
  type ProjectKnowledgeView,
} from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import type { AlwaysInstructionsView } from "@orvlet/shared/always-instructions";

const STATUS_LABEL: Record<PinnedKnowledgeEntry["status"], string> = {
  included: "Included",
  truncated: "Included, truncated",
  "over-budget": "Not included: over the budget",
  blocked: "Blocked",
  missing: "Missing",
  "not-text": "Not a text file",
  "too-large": "Too large (over 256 KiB)",
  "outside-project": "Outside the project",
};

function formatCount(chars: number): string {
  return `${chars.toLocaleString()} characters · ≈ ${estimateTokens(chars).toLocaleString()} tokens`;
}

export function ProjectKnowledgeDialog({
  target,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  onClose: () => void;
}) {
  const service = useOptionalBaseWorkspaceServices()?.projectKnowledgeService ?? null;
  const platform = usePlatform();
  const [view, setView] = useState<ProjectKnowledgeView | null>(null);
  const [draft, setDraft] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [alwaysInstructionsDirty, setAlwaysInstructionsDirty] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });

  const apply = useCallback((next: ProjectKnowledgeView, resetDraft: boolean) => {
    setView(next);
    if (resetDraft) setDraft(next.agentsMd.text);
  }, []);

  const load = useCallback(async () => {
    if (!service) return;
    try {
      apply(await service.getProjectKnowledge(target), true);
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [apply, service, target]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (label: string, operation: () => Promise<ProjectKnowledgeView>, resetDraft: boolean) => {
    setBusy(true);
    try {
      apply(await operation(), resetDraft);
      setError(null);
      return true;
    } catch (runError) {
      setError(`${label}: ${errorText(runError)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const setPins = (pinnedPaths: string[]) =>
    service ? run("Could not update pins", () => service.setPinnedPaths({ ...target, pinnedPaths }), false) : Promise.resolve(false);

  const addPin = async (path: string) => {
    if (!view || !path.trim()) return;
    if (await setPins([...view.pinnedPaths, path.trim()])) setPathInput("");
  };

  const pickFile = async () => {
    try {
      const picked = await platform.selectFile();
      if (picked) await addPin(picked);
    } catch (pickError) {
      setError(`Could not open the file picker: ${errorText(pickError)}`);
    }
  };

  const move = (index: number, delta: number) => {
    if (!view) return;
    const next = [...view.pinnedPaths];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    void setPins(next);
  };

  const agentsMd = view?.agentsMd;
  const dirty = Boolean(agentsMd && !agentsMd.tooLarge && draft !== agentsMd.text);
  const canEditPins = Boolean(view && !view.storeError);
  // Closing (Escape, the outside click or Close) with unsaved text in either editor asks first.
  const hasUnsavedEdits = dirty || alwaysInstructionsDirty;
  const requestClose = () => {
    if (hasUnsavedEdits) setConfirmDiscardOpen(true);
    else onClose();
  };

  return (
    <>
    <Dialog open onOpenChange={(open) => !open && requestClose()}>
      <DialogContent className="max-w-3xl" data-testid="project-knowledge-dialog">
        <DialogHeader>
          <DialogTitle>Instructions &amp; knowledge</DialogTitle>
          <DialogDescription>
            For {view?.root ?? target.workspacePath}. Changes apply to new tasks and to tasks resumed after the change.
          </DialogDescription>
        </DialogHeader>
        {!service ? (
          <div className="text-ui-base text-foreground-subtle">This window's Host does not provide project knowledge.</div>
        ) : null}
        {error ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-sm text-foreground">
            {error}
          </div>
        ) : null}
        {view ? (
          <div className="max-h-[65vh] min-w-0 space-y-5 overflow-y-auto pr-1">
            <section className="space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-ui-base font-medium text-foreground">AGENTS.md</h3>
                <span className="text-ui-sm text-foreground-subtle">
                  {agentsMd?.exists ? formatCount(draft.length) : "Not created yet"}
                </span>
              </div>
              <p className="text-ui-sm text-foreground-subtle">
                The agent reads AGENTS.md itself when a task starts, together with AGENTS.md files in parent folders up to the
                repository root.
              </p>
              {agentsMd?.tooLarge ? (
                <div className="text-ui-sm text-foreground-subtle">AGENTS.md is too large to edit here.</div>
              ) : (
                <Textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="Project rules for the agent, for example how to build and test."
                  className="min-h-40 font-mono text-ui-sm"
                  data-testid="project-knowledge-agents-md"
                />
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" disabled={!dirty || busy} onClick={() => setDraft(agentsMd?.text ?? "")}>
                  <RotateCcw className="size-3.5" />
                  Revert
                </Button>
                <Button
                  size="sm"
                  disabled={!dirty || busy}
                  data-testid="project-knowledge-save-agents-md"
                  onClick={() =>
                    void run(
                      "Could not save AGENTS.md",
                      () => service!.saveAgentsMd({ ...target, text: draft, expectedSha256: agentsMd?.sha256 ?? null }),
                      true,
                    ).then((ok) => ok && toast("AGENTS.md saved"))
                  }
                >
                  {agentsMd?.exists ? "Save" : "Create AGENTS.md"}
                </Button>
              </div>
            </section>

            <section className="space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-ui-base font-medium text-foreground">Pinned knowledge</h3>
                <span className="text-ui-sm text-foreground-subtle">
                  {view.pinnedPaths.length} of {PROJECT_KNOWLEDGE_MAX_PINS} files
                </span>
              </div>
              <p className="text-ui-sm text-foreground-subtle">
                Pinned files are added to every new task as reference material, in this order, within a budget of{" "}
                {formatCount(view.budgetChars)}. Files with instructions that try to override the user are blocked.
              </p>
              {view.storeError ? <div className="text-ui-sm text-destructive">{view.storeError}</div> : null}
              <ul className="divide-y divide-border rounded-md border border-border" data-testid="project-knowledge-pins">
                {view.entries.length === 0 ? (
                  <li className="px-3 py-2 text-ui-sm text-foreground-subtle">No files pinned.</li>
                ) : null}
                {view.entries.map((entry, index) => (
                  <li key={entry.path} className="flex min-w-0 items-center gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-ui-sm text-foreground" title={entry.path}>
                        {entry.path}
                      </div>
                      <div
                        className={
                          entry.status === "included" || entry.status === "truncated"
                            ? "text-ui-xs text-foreground-subtle"
                            : "text-ui-xs text-warning"
                        }
                      >
                        {STATUS_LABEL[entry.status]}
                        {entry.includedChars > 0 ? ` · ${formatCount(entry.includedChars)}` : ""}
                        {entry.reasons?.length ? `: ${entry.reasons.join("; ")}` : ""}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${entry.path} up`}
                      title="Move up"
                      disabled={!canEditPins || busy || index === 0}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${entry.path} down`}
                      title="Move down"
                      disabled={!canEditPins || busy || index === view.entries.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${entry.path}`}
                      title="Remove"
                      disabled={!canEditPins || busy}
                      onClick={() => void setPins(view.pinnedPaths.filter((path) => path !== entry.path))}
                    >
                      <Trash2 />
                    </Button>
                  </li>
                ))}
              </ul>
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addPin(pathInput);
                }}
              >
                <Input
                  value={pathInput}
                  onChange={(event) => setPathInput(event.target.value)}
                  placeholder="Project-relative path, for example docs/architecture.md"
                  className="font-mono"
                  disabled={!canEditPins || busy}
                  data-testid="project-knowledge-path-input"
                />
                <Button type="submit" variant="outline" size="sm" disabled={!canEditPins || busy || !pathInput.trim()}>
                  Pin
                </Button>
                {platform.canSelectFilePath ? (
                  <Button type="button" variant="outline" size="sm" disabled={!canEditPins || busy} onClick={() => void pickFile()}>
                    <FilePlus2 className="size-3.5" />
                    Add file…
                  </Button>
                ) : null}
              </form>
              <div className="text-ui-sm text-foreground" data-testid="project-knowledge-total">
                Sent to the agent: {formatCount(view.totalChars)} of the {view.budgetChars.toLocaleString()}-character budget
              </div>
            </section>

            <ProjectAlwaysInstructionsSection target={target} onDirtyChange={setAlwaysInstructionsDirty} />
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={requestClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <AlertDialog open={confirmDiscardOpen} onOpenChange={(nextOpen) => !nextOpen && setConfirmDiscardOpen(false)}>
      <AlertDialogContent data-testid="project-knowledge-discard-dialog">
        <AlertDialogTitle>{t("settingsTrust.knowledge.discardTitle")}</AlertDialogTitle>
        <AlertDialogDescription>{t("settingsTrust.knowledge.discardBody")}</AlertDialogDescription>
        <AlertDialogFooter>
          <Button type="button" variant="ghost" onClick={() => setConfirmDiscardOpen(false)}>
            {t("settingsTrust.knowledge.keepEditing")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-testid="project-knowledge-discard"
            onClick={() => {
              setConfirmDiscardOpen(false);
              onClose();
            }}
          >
            {t("settingsTrust.knowledge.discard")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}

/** "Every turn" (specs/personalization.md): the project's `.orvlet/always-instructions.md`. */
function ProjectAlwaysInstructionsSection({
  target,
  onDirtyChange,
}: {
  target: ProjectAuthoringTarget;
  /** Tells the dialog whether this editor holds unsaved text, so closing can ask first. */
  onDirtyChange: (dirty: boolean) => void;
}) {
  const service = useOptionalBaseWorkspaceServices()?.projectKnowledgeService ?? null;
  const [view, setView] = useState<AlwaysInstructionsView | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    void service
      .getAlwaysInstructions(target)
      .then((next) => {
        if (cancelled) return;
        setView(next);
        setDraft(next.project?.text ?? "");
      })
      .catch((loadError: unknown) => !cancelled && setError(errorText(loadError)));
    return () => {
      cancelled = true;
    };
  }, [service, target]);

  const dirty = Boolean(view?.project && draft !== view.project.text);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  if (!service || !view?.project) return null;
  const project = view.project;
  const save = async () => {
    setBusy(true);
    try {
      const next = await service.saveAlwaysInstructions({
        scope: "project",
        ...target,
        text: draft,
        expectedSha256: project.sha256,
      });
      setView(next);
      setDraft(next.project?.text ?? "");
      setError(null);
      toast("Saved. The next turn of this project's tasks uses it.");
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-2" data-testid="project-always-instructions">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">Every turn</h3>
        <span className="text-ui-sm text-foreground-subtle">
          {project.applied ? "Sent with every turn" : project.skippedReason ? `Not used: ${project.skippedReason}` : "Empty"}
        </span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Short instructions sent with every turn of this project's tasks (<code>.orvlet/always-instructions.md</code>). They
        are used only while the folder is trusted.
      </p>
      <Textarea
        value={draft}
        rows={4}
        aria-label="Project instructions for every turn"
        data-testid="project-always-instructions-text"
        onChange={(event) => setDraft(event.target.value)}
      />
      {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
      <div className="flex justify-end">
        <Button type="button" size="sm" disabled={busy || draft === project.text} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </section>
  );
}
