// Learning and application plans of a local project (specs/guided-study.md, "Learning plans"): goals,
// institutions or programs, requirements and deadlines with sources, reviewed suggestions, corrections,
// the conflict review and an explicit calendar export the user saves. The Local Host owns every plan.
import { useCallback, useEffect, useState } from "react";
import { PLAN_ITEM_KIND_LABELS, type PlanSuggestion, type PlanSummary, type PlanView } from "@orvlet/shared/learning-plans";
import type { ILearningService, PlanRef } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

import { DATE_STATE_LABEL, EXPORT_STATE_LABEL, ItemForm, PlanGoalsAndTargets, PlanTitleHeader, draftOf, inputOf, localToday, nextId } from "@/learning/learningPlanParts.js";

export { localToday };

export function LearningPlansDialog({
  target,
  suggestion,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  suggestion?: { title: string; value: PlanSuggestion };
  onClose: () => void;
}) {
  const service: ILearningService | null = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const platform = useOptionalPlatform();
  const [plans, setPlans] = useState<PlanSummary[] | null>(null);
  const [damaged, setDamaged] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [pending, setPending] = useState(suggestion ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState(suggestion?.title ?? "");
  const [editing, setEditing] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const project = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };
  const ref = (planId: string): PlanRef => ({ ...project, planId, today: localToday() });

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const listed = await service.listPlans({ ...project, today: localToday() });
      setPlans(listed.plans);
      setDamaged(listed.damaged);
      setSelected((value) => value ?? listed.plans[0]?.id ?? null);
    } catch (listError) {
      setError(errorText(listError));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.workspacePath, target.workspaceIdentity]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!service || !selected) {
      setPlan(null);
      return;
    }
    let live = true;
    service
      .getPlan(ref(selected))
      .then((next) => {
        if (live) setPlan(next);
      })
      .catch((loadError: unknown) => {
        if (live) setError(errorText(loadError));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, selected, target.workspacePath, target.workspaceIdentity]);

  const run = async (operation: () => Promise<PlanView>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await operation();
      setPlan(next);
      setSelected(next.id);
      if (done) toast(done);
      void refresh();
      return true;
    } catch (runError) {
      logger.warn("[learning-plans] a plan change failed");
      setError(errorText(runError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const exportCalendar = async () => {
    if (!service || !plan) return;
    if (!platform?.saveFile) {
      setError("Saving files is not available here.");
      return;
    }
    setBusy(true);
    setError(null);
    setExportNote(null);
    try {
      const preview = await service.preparePlanExport(ref(plan.id));
      const bytes = new TextEncoder().encode(preview.text);
      const result = await platform.saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, suggestedName: preview.fileName });
      if (!result.success) {
        setExportNote(
          result.canceled
            ? "Export cancelled. Nothing was written, and the plan's calendar state is unchanged."
            : `The calendar file could not be saved${result.error ? `: ${result.error}` : "."} The plan's calendar state is unchanged.`,
        );
        return;
      }
      const next = await service.recordPlanExport({ ...ref(plan.id), basedOn: preview.basedOn, itemIds: preview.events.map((event) => event.id) });
      setPlan(next);
      const cancelled = preview.events.filter((event) => event.cancelled).length;
      setExportNote(
        `Saved ${preview.events.length} calendar ${preview.events.length === 1 ? "entry" : "entries"}${cancelled ? ` (${cancelled} marked cancelled)` : ""} to ${result.path ?? preview.fileName}. Import the file into your calendar app.${
          preview.held.length ? ` Not exported: ${preview.held.map((entry) => `${entry.title} (${entry.reason.toLowerCase()})`).join("; ")}.` : ""
        }`,
      );
    } catch (exportError) {
      setError(errorText(exportError));
    } finally {
      setBusy(false);
    }
  };

  const createPlan = async (title: string) => {
    if (!service) return;
    const ok = await run(() => service.createPlan({ ...project, title, today: localToday() }), "Plan created.");
    if (ok) setNewTitle("");
  };

  const removePlan = async () => {
    if (!service || !plan) return;
    setBusy(true);
    setError(null);
    try {
      await service.deletePlan(ref(plan.id));
      toast("Plan deleted.");
      setPlan(null);
      setSelected(null);
      setRenaming(null);
      setConfirmDelete(false);
      await refresh();
    } catch (deleteError) {
      setError(errorText(deleteError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-4xl gap-4 overflow-y-auto" data-testid="learning-plans-dialog">
        <DialogHeader>
          <DialogTitle>Learning plans</DialogTitle>
          <DialogDescription>
            Goals, requirements and deadlines you keep for this project, on this computer. Orvlet does not submit applications; calendar export writes only a
            file you choose.
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm">Learning plans are available in the desktop app for local projects.</p> : null}
        {pending ? (
          <div className="flex flex-wrap items-center gap-2 rounded border border-border p-2 text-ui-sm" data-testid="plan-suggestion-pending">
            <span>
              Suggested by an answer: “{pending.title}”, {pending.value.items.length} items. They wait for your review in the plan.
            </span>
            {plan ? (
              <Button
                size="xs"
                disabled={busy}
                data-testid="plan-suggestion-add"
                onClick={() =>
                  void run(() => service!.addPlanSuggestion({ ...ref(plan.id), suggestion: pending.value }), "Suggestions added for review.").then((ok) => {
                    if (ok) setPending(null);
                  })
                }
              >
                Add to “{plan.title}”
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" onClick={() => setPending(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}
        <div className="grid min-h-0 grid-cols-1 gap-4 sm:grid-cols-[12rem_1fr]">
          <div className="flex flex-col gap-2">
            <ul className="flex flex-col gap-1" aria-label="Plans" data-testid="learning-plan-list">
              {(plans ?? []).map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    className={cn("flex w-full flex-col rounded px-2 py-1.5 text-left hover:bg-surface-hover", selected === entry.id && "bg-surface-hover")}
                    data-testid={`learning-plan-${entry.id}`}
                    onClick={() => {
                      setSelected(entry.id);
                      setRenaming(null);
                      setConfirmDelete(false);
                    }}
                  >
                    <span className="break-words text-ui-sm font-medium">{entry.title}</span>
                    <span className="text-ui-xs text-foreground-subtle">
                      {entry.items} items · {entry.issues} to review
                    </span>
                  </button>
                </li>
              ))}
              {damaged > 0 ? <li className="text-ui-xs text-warning">{damaged} plan files could not be read and were left unchanged.</li> : null}
            </ul>
            <Input aria-label="New plan title" placeholder="New plan title" value={newTitle} maxLength={300} onChange={(event) => setNewTitle(event.target.value)} />
            <Button size="xs" variant="outline" disabled={busy || !newTitle.trim()} data-testid="learning-plan-create" onClick={() => void createPlan(newTitle)}>
              Create plan
            </Button>
          </div>
          {plan ? (
            <div className="flex min-w-0 flex-col gap-4" data-testid="learning-plan-view" data-plan-id={plan.id}>
              <PlanTitleHeader
                title={plan.title}
                renaming={renaming}
                busy={busy}
                onStartRename={() => setRenaming(plan.title)}
                onChangeRename={setRenaming}
                onCancelRename={() => setRenaming(null)}
                onSaveRename={(title) =>
                  void run(() => service!.renamePlan({ ...ref(plan.id), title }), "Plan renamed.").then((ok) => {
                    if (ok) setRenaming(null);
                  })
                }
              />

              <section className="flex flex-col gap-1" aria-label="Review" data-testid="plan-issues" data-issue-count={plan.issues.length}>
                <h4 className="text-ui-sm font-medium">Needs attention ({plan.issues.length})</h4>
                {plan.issues.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No conflicts or gaps.</p> : null}
                <ul className="flex flex-col gap-1">
                  {plan.issues.map((issue, index) => (
                    <li key={index} className="text-ui-sm" data-issue-kind={issue.kind}>
                      {issue.detail}
                    </li>
                  ))}
                </ul>
              </section>

              <PlanGoalsAndTargets plan={plan} busy={busy} service={service!} planRef={ref(plan.id)} run={run} />

              <section className="flex flex-col gap-2" aria-label="Items">
                <div className="flex items-center justify-between">
                  <h4 className="text-ui-sm font-medium">Requirements, deadlines and next steps</h4>
                  <Button size="xs" variant="outline" disabled={busy} data-testid="plan-item-add" onClick={() => setEditing("__new__")}>
                    Add item
                  </Button>
                </div>
                {editing === "__new__" ? (
                  <ItemForm
                    plan={plan}
                    initial={draftOf(null, nextId("item", plan.items))}
                    busy={busy}
                    label="Add"
                    onCancel={() => setEditing(null)}
                    onSave={(draft) =>
                      void run(() => service!.savePlanItem({ ...ref(plan.id), item: inputOf(draft) }), "Item added.").then((ok) => {
                        if (ok) setEditing(null);
                      })
                    }
                  />
                ) : null}
                <ul className="flex flex-col gap-2" data-testid="plan-items">
                  {plan.items.map((item) => (
                    <li
                      key={item.id}
                      className="rounded border border-border p-2 text-ui-sm"
                      data-plan-item-id={item.id}
                      data-status={item.status}
                      data-reviewed={item.reviewed ? "true" : "false"}
                      data-export-state={item.exportState}
                    >
                      {editing === item.id ? (
                        <ItemForm
                          plan={plan}
                          initial={draftOf(item, item.id)}
                          busy={busy}
                          label="Save correction"
                          onCancel={() => setEditing(null)}
                          onSave={(draft) =>
                            void run(() => service!.savePlanItem({ ...ref(plan.id), item: inputOf(draft, item.dependsOn) }), "Correction saved.").then((ok) => {
                              if (ok) setEditing(null);
                            })
                          }
                        />
                      ) : (
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={cn("font-medium", item.status === "cancelled" && "line-through")}>{item.title}</span>
                            <Badge variant="outline">{PLAN_ITEM_KIND_LABELS[item.kind]}</Badge>
                            {!item.reviewed ? <Badge>Suggested, not reviewed</Badge> : null}
                            {item.status !== "open" ? <Badge variant="secondary">{item.status === "done" ? "Marked done by you" : "Cancelled"}</Badge> : null}
                            {EXPORT_STATE_LABEL[item.exportState] ? <Badge variant="outline">{EXPORT_STATE_LABEL[item.exportState]}</Badge> : null}
                          </div>
                          <span className="text-ui-xs text-foreground-subtle">
                            {plan.targets.find((entry) => entry.id === item.target)?.name ?? "No institution"} · {item.due ?? "no date"} · {DATE_STATE_LABEL[item.dateState]} ·{" "}
                            {item.source ? `Source: ${item.source.label}${item.source.reference ? ` (${item.source.reference})` : ""}, checked ${item.source.checkedOn}` : "No source"}
                          </span>
                          {item.corrections.length ? (
                            <details className="text-ui-xs text-foreground-subtle">
                              <summary className="cursor-pointer">{item.corrections.length} corrections</summary>
                              <ul>
                                {item.corrections.map((entry, index) => (
                                  <li key={index}>
                                    {new Date(entry.at).toLocaleString()}: {entry.field} “{entry.from || "—"}” → “{entry.to || "—"}”
                                  </li>
                                ))}
                              </ul>
                            </details>
                          ) : null}
                          <div className="flex flex-wrap gap-1">
                            {!item.reviewed ? (
                              <>
                                <Button size="xs" variant="outline" disabled={busy} aria-label={`Accept ${item.title}`} onClick={() => void run(() => service!.reviewPlanItem({ ...ref(plan.id), itemId: item.id, accept: true }))}>
                                  Accept
                                </Button>
                                <Button size="xs" variant="ghost" disabled={busy} aria-label={`Reject ${item.title}`} onClick={() => void run(() => service!.reviewPlanItem({ ...ref(plan.id), itemId: item.id, accept: false }))}>
                                  Reject
                                </Button>
                              </>
                            ) : null}
                            <Button size="xs" variant="ghost" disabled={busy} aria-label={`Correct ${item.title}`} onClick={() => setEditing(item.id)}>
                              Correct
                            </Button>
                            {item.reviewed && item.status === "open" ? (
                              <>
                                <Button size="xs" variant="ghost" disabled={busy} aria-label={`Mark done ${item.title}`} onClick={() => void run(() => service!.setPlanItemStatus({ ...ref(plan.id), itemId: item.id, status: "done" }))}>
                                  Mark done
                                </Button>
                                <Button size="xs" variant="ghost" disabled={busy} aria-label={`Cancel ${item.title}`} onClick={() => void run(() => service!.setPlanItemStatus({ ...ref(plan.id), itemId: item.id, status: "cancelled" }))}>
                                  Cancel item
                                </Button>
                              </>
                            ) : null}
                            {item.reviewed && item.status !== "open" ? (
                              <Button size="xs" variant="ghost" disabled={busy} aria-label={`Reopen ${item.title}`} onClick={() => void run(() => service!.setPlanItemStatus({ ...ref(plan.id), itemId: item.id, status: "open" }))}>
                                Reopen
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-col gap-2 border-t border-border pt-3" aria-label="Calendar export" data-testid="plan-export">
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" disabled={busy} data-testid="plan-export-button" onClick={() => void exportCalendar()}>
                    Export to calendar file (.ics)…
                  </Button>
                  <span className="text-ui-xs text-foreground-subtle">
                    {plan.lastExportAt ? `Last exported ${new Date(plan.lastExportAt).toLocaleString()}.` : "Not exported yet."} Only reviewed items with a date and no
                    unresolved conflict are written; cancelled items already exported are written as cancelled.
                  </span>
                </div>
                {exportNote ? (
                  <p className="text-ui-sm" role="status" data-testid="plan-export-note">
                    {exportNote}
                  </p>
                ) : null}
              </section>

              <div className="flex justify-end gap-2 border-t border-border pt-3">
                {confirmDelete ? (
                  <>
                    <span className="text-ui-sm">Delete this plan?</span>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                      Keep
                    </Button>
                    <Button size="sm" variant="destructive" disabled={busy} data-testid="plan-delete-confirm" onClick={() => void removePlan()}>
                      Delete plan
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="plan-delete" onClick={() => setConfirmDelete(true)}>
                    Delete plan…
                  </Button>
                )}
              </div>
            </div>
          ) : null}
        </div>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="learning-plans-error">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
