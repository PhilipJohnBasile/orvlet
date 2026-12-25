/* oxlint-disable eslint(max-lines) -- One review dialog owns the workspace view, the pending suggestion, the evidence review state and the draft preview; splitting it would scatter cross-state transitions across files. */
// Career workspaces of a local project (specs/career-evidence.md, row 1533): selected job listings
// and candidate files as sources, job-related criteria with cited evidence, visible uncertainty and
// missing facts, membership and human decisions, and drafts that are prepared for review and saved
// as files. Nothing here sends, submits or schedules anything; the Local Host owns every workspace.
import { useCallback, useEffect, useState } from "react";
import {
  CAREER_CRITERION_KIND_LABELS,
  CAREER_DECISION_LABELS,
  CAREER_EVIDENCE_STATE_LABELS,
  CAREER_MEMBER_ROLE_LABELS,
  CAREER_SOURCE_KIND_LABELS,
  CAREER_UNCERTAINTY_LABELS,
  CAREER_UNCERTAINTIES,
  EMPLOYER_DECISIONS,
  JOBSEEKER_CANDIDATE_ID,
  JOBSEEKER_DECISIONS,
  type CareerCriterionKind,
  type CareerDecisionKind,
  type CareerEvidenceInput,
  type CareerListingInput,
  type CareerMemberRole,
  type CareerRole,
  type CareerSourceKind,
  type CareerSuggestion,
  type CareerSummary,
  type CareerUncertainty,
  type CareerView,
} from "@orvlet/shared/career-evidence";
import type { CareerDraftKind, CareerWorkspaceRef, ICareerService } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

/** The local calendar date, which the Host uses for listing staleness. */
export function localToday(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function nextId(prefix: string, taken: Array<{ id: string }>): string {
  for (let index = taken.length + 1; ; index++) {
    const id = `${prefix}-${index}`;
    if (!taken.some((entry) => entry.id === id)) return id;
  }
}

interface CriterionDraft {
  id: string;
  text: string;
  kind: CareerCriterionKind;
}

function ListingForm({
  initial,
  sources,
  busy,
  label,
  onSave,
  onCancel,
}: {
  initial: CareerListingInput;
  sources: CareerView["sources"];
  busy: boolean;
  label: string;
  onSave: (listing: CareerListingInput) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<CareerListingInput>(initial);
  const [criterion, setCriterion] = useState<CriterionDraft>({ id: "", text: "", kind: "required" });
  const set = (change: Partial<CareerListingInput>) => setDraft((current) => ({ ...current, ...change }));
  return (
    <div className="grid grid-cols-1 gap-2 rounded border border-border p-2 sm:grid-cols-2" data-testid="career-listing-form">
      <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
        Listing title
        <Input aria-label="Listing title" value={draft.title} maxLength={300} onChange={(event) => set({ title: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Listing source
        <Select value={toSelectValue(draft.source ?? "")} onValueChange={(value) => set({ source: fromSelectValue(value) || undefined })}>
          <SelectTrigger aria-label="Listing source" className="justify-between">
            <SelectValue placeholder="None" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={toSelectValue("")}>None</SelectItem>
            {sources.map((source) => (
              <SelectItem key={source.id} value={source.id}>
                {source.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Checked on
        <Input type="date" aria-label="Checked on" value={draft.checkedOn} onChange={(event) => set({ checkedOn: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Posted on
        <Input type="date" aria-label="Posted on" value={draft.postedOn ?? ""} onChange={(event) => set({ postedOn: event.target.value || undefined })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Closes on
        <Input type="date" aria-label="Closes on" value={draft.closesOn ?? ""} onChange={(event) => set({ closesOn: event.target.value || undefined })} />
      </label>
      <ul className="flex flex-col gap-1 sm:col-span-2" aria-label="Criteria" data-testid="career-listing-criteria">
        {draft.criteria.map((entry) => (
          <li key={entry.id} className="flex items-center gap-2 text-ui-xs" data-criterion-id={entry.id}>
            <span className="flex-1 break-words">
              {entry.text} ({CAREER_CRITERION_KIND_LABELS[entry.kind]})
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Remove criterion ${entry.text}`}
              onClick={() => set({ criteria: draft.criteria.filter((item) => item.id !== entry.id) })}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <label className="flex flex-col gap-1 text-ui-xs">
        Criterion text
        <Input aria-label="Criterion text" value={criterion.text} maxLength={300} onChange={(event) => setCriterion({ ...criterion, text: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Criterion kind
        <Select value={toSelectValue(criterion.kind)} onValueChange={(value) => setCriterion({ ...criterion, kind: fromSelectValue(value) as CareerCriterionKind })}>
          <SelectTrigger aria-label="Criterion kind" className="justify-between">
            <SelectValue placeholder="Select a criterion kind" />
          </SelectTrigger>
          <SelectContent>
            {(["required", "preferred"] as const).map((kind) => (
              <SelectItem key={kind} value={kind}>
                {CAREER_CRITERION_KIND_LABELS[kind]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <div className="sm:col-span-2">
        <Button
          size="xs"
          variant="outline"
          disabled={!criterion.text.trim()}
          data-testid="career-criterion-add"
          onClick={() => {
            set({ criteria: [...draft.criteria, { id: nextId("crit", draft.criteria), text: criterion.text.trim(), kind: criterion.kind }] });
            setCriterion({ id: "", text: "", kind: "required" });
          }}
        >
          Add criterion
        </Button>
      </div>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="xs" disabled={busy || !draft.title.trim() || draft.criteria.length === 0} data-testid="career-listing-save" onClick={() => onSave(draft)}>
          {label}
        </Button>
      </div>
    </div>
  );
}

export function CareerWorkspaceDialog({
  target,
  suggestion,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  suggestion?: { title: string; value: CareerSuggestion };
  onClose: () => void;
}) {
  const service: ICareerService | null = useOptionalBaseWorkspaceServices()?.careerService ?? null;
  const platform = useOptionalPlatform();
  const [workspaces, setWorkspaces] = useState<CareerSummary[] | null>(null);
  const [damaged, setDamaged] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<CareerView | null>(null);
  const [pending, setPending] = useState(suggestion ?? null);
  const [suggestionCandidate, setSuggestionCandidate] = useState("");
  const [outcome, setOutcome] = useState<{ added: string[]; refused: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState(suggestion?.title ?? "");
  const [newRole, setNewRole] = useState<CareerRole>("jobseeker");
  const [goal, setGoal] = useState("");
  const [source, setSource] = useState({ label: "", path: "", kind: "listing" as CareerSourceKind });
  const [listingDraft, setListingDraft] = useState<CareerListingInput | null>(null);
  const [candidateLabel, setCandidateLabel] = useState("");
  const [member, setMember] = useState({ name: "", role: "reviewer" as CareerMemberRole });
  const [evidence, setEvidence] = useState<CareerEvidenceInput & { by: string }>({
    id: "",
    listing: "",
    criterion: "",
    candidate: "",
    source: "",
    quote: "",
    uncertainty: "none" as CareerUncertainty,
    by: "",
  });
  const [decision, setDecision] = useState({ listing: "", candidate: "", decision: "" as CareerDecisionKind | "", reason: "", by: "" });
  const [draftTarget, setDraftTarget] = useState({ listing: "", candidate: "", by: "" });
  const [draftKind, setDraftKind] = useState<{ kind: CareerDraftKind; text: string; fileName: string; note: string } | null>(null);
  const [proposalDate, setProposalDate] = useState(localToday());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const project = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };
  const ref = (workspaceId: string): CareerWorkspaceRef => ({ ...project, workspaceId, today: localToday() });

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const listed = await service.listWorkspaces({ ...project, today: localToday() });
      setWorkspaces(listed.workspaces);
      setDamaged(listed.damaged);
      setSelected((value) => value ?? listed.workspaces[0]?.id ?? null);
    } catch (listError) {
      setError(errorText(listError));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.workspacePath, target.workspaceIdentity]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const [connectors, setConnectors] = useState<{ jobsPlatforms: string[]; deliveryRoutes: string[]; note: string } | null>(null);
  useEffect(() => {
    if (!service) return;
    let live = true;
    service
      .connectorAvailability()
      .then((value) => {
        if (live) setConnectors(value);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [service]);

  useEffect(() => {
    if (!service || !selected) {
      setWorkspace(null);
      return;
    }
    let live = true;
    service
      .getWorkspace(ref(selected))
      .then((next) => {
        if (live) {
          setWorkspace(next);
          setSuggestionCandidate((value) => value || (next.role === "jobseeker" ? JOBSEEKER_CANDIDATE_ID : (next.candidates[0]?.id ?? "")));
        }
      })
      .catch((loadError: unknown) => {
        if (live) setError(errorText(loadError));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, selected, target.workspacePath, target.workspaceIdentity]);

  const run = async (operation: () => Promise<CareerView>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await operation();
      setWorkspace(next);
      setSelected(next.id);
      if (done) toast(done);
      void refresh();
      return true;
    } catch (runError) {
      logger.warn("[career] a career workspace change failed");
      setError(errorText(runError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const prepare = async (kind: CareerDraftKind) => {
    if (!service || !workspace) return;
    setBusy(true);
    setError(null);
    try {
      const prepared = await service.prepareDraft({
        ...ref(workspace.id),
        kind,
        listingId: draftTarget.listing || workspace.listings[0]?.id || "",
        candidateId: draftTarget.candidate || suggestionCandidate || workspace.candidates[0]?.id || "",
        ...(workspace.role === "employer" ? { by: draftTarget.by || activeMemberId } : {}),
        ...(kind === "interview-proposal" ? { when: { date: proposalDate } } : {}),
      });
      setDraftKind({ kind, text: prepared.text, fileName: prepared.fileName, note: prepared.note });
    } catch (prepareError) {
      setError(errorText(prepareError));
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    if (!draftKind) return;
    if (!platform?.saveFile) {
      setError("Saving files is not available here.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const bytes = new TextEncoder().encode(draftKind.text);
      const result = await platform.saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, suggestedName: draftKind.fileName });
      if (!result.success) {
        toast(result.canceled ? "Save cancelled. Nothing was written, and nothing was sent." : `The draft could not be saved${result.error ? `: ${result.error}` : "."} Nothing was sent.`);
        return;
      }
      toast(`Saved ${result.path ?? draftKind.fileName}. Review it before you use it; Orvlet did not send, submit or schedule anything.`);
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setBusy(false);
    }
  };

  const addSuggestion = async () => {
    if (!service || !workspace || !pending) return;
    setBusy(true);
    setError(null);
    try {
      const result = await service.addCareerSuggestion({ ...ref(workspace.id), suggestion: pending.value, candidateId: suggestionCandidate || workspace.candidates[0]?.id || JOBSEEKER_CANDIDATE_ID });
      setWorkspace(result.workspace);
      setOutcome({
        added: [...result.addedCriteria.map((text) => `Criterion added: ${text}`), ...result.addedSources.map((path) => `Source added: ${path}`), ...result.addedEvidence.map((id) => `Evidence added for review: ${id}`)],
        refused: [...result.refusedCriteria, ...result.refusedSources, ...result.refusedEvidence],
      });
      setPending(null);
      void refresh();
    } catch (addError) {
      setError(errorText(addError));
    } finally {
      setBusy(false);
    }
  };

  const activeMemberId = workspace?.members.find((entry) => entry.status === "active")?.id ?? "";

  const removeWorkspace = async () => {
    if (!service || !workspace) return;
    setBusy(true);
    setError(null);
    try {
      await service.deleteWorkspace(ref(workspace.id));
      toast("Career workspace deleted.");
      setWorkspace(null);
      setSelected(null);
      setDraftKind(null);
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
      <DialogContent className="max-h-[85vh] max-w-5xl gap-4 overflow-y-auto" data-testid="career-dialog">
        <DialogHeader>
          <DialogTitle>Career workspaces</DialogTitle>
          <DialogDescription>
            Job listings and candidate material you selected in this project, with the criteria, evidence and uncertainty a reviewer can check. Orvlet never decides,
            never submits an application and never sends anything: drafts are files you save and review.
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm">Career workspaces are available in the desktop app for local projects.</p> : null}
        {connectors ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="career-connector-note" data-jobs-platforms={connectors.jobsPlatforms.length}>
            {connectors.note}
            {connectors.deliveryRoutes.length ? ` External delivery routes that exist today: ${connectors.deliveryRoutes.join(", ")}.` : ""}
          </p>
        ) : null}
        {pending ? (
          <div className="flex flex-col gap-2 rounded border border-border p-2 text-ui-sm" data-testid="career-suggestion-pending">
            <span>
              Suggested by an answer: “{pending.title}”, {pending.value.listing.criteria.length} criteria, {pending.value.evidence.length} evidence
              {pending.value.missing?.length ? `, ${pending.value.missing.length} facts not found` : ""}. Every entry waits for your review in the workspace.
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {workspace && workspace.role === "employer" ? (
                <label className="flex items-center gap-1 text-ui-xs">
                  Candidate
                  <Select value={toSelectValue(suggestionCandidate)} onValueChange={(value) => setSuggestionCandidate(fromSelectValue(value))}>
                    <SelectTrigger aria-label="Suggestion candidate" className="justify-between">
                      <SelectValue placeholder="Select a candidate" />
                    </SelectTrigger>
                    <SelectContent>
                      {workspace.candidates.map((entry) => (
                        <SelectItem key={entry.id} value={entry.id}>
                          {entry.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              ) : null}
              {workspace ? (
                <Button size="xs" disabled={busy} data-testid="career-suggestion-add" onClick={() => void addSuggestion()}>
                  Add to “{workspace.title}”
                </Button>
              ) : null}
              <Button size="xs" variant="ghost" onClick={() => setPending(null)}>
                Dismiss
              </Button>
            </div>
            {pending.value.missing?.length ? (
              <ul className="list-disc pl-4 text-ui-xs text-foreground-subtle" aria-label="Facts the answer could not find">
                {pending.value.missing.map((fact, index) => (
                  <li key={index}>{fact}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {outcome ? (
          <div className="flex flex-col gap-1 rounded border border-border p-2 text-ui-xs" data-testid="career-suggestion-outcome">
            {[...outcome.added, ...outcome.refused].map((line, index) => (
              <span key={index} data-outcome-kind={outcome.added.includes(line) ? "added" : "refused"}>
                {line}
              </span>
            ))}
            <Button size="xs" variant="ghost" onClick={() => setOutcome(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}
        <div className="grid min-h-0 grid-cols-1 gap-4 sm:grid-cols-[12rem_1fr]">
          <div className="flex flex-col gap-2">
            <ul className="flex flex-col gap-1" aria-label="Career workspaces" data-testid="career-workspace-list">
              {(workspaces ?? []).map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    className={cn("flex w-full flex-col rounded px-2 py-1.5 text-left hover:bg-surface-hover", selected === entry.id && "bg-surface-hover")}
                    data-testid={`career-workspace-${entry.id}`}
                    onClick={() => {
                      setSelected(entry.id);
                      setConfirmDelete(false);
                    }}
                  >
                    <span className="break-words text-ui-sm font-medium">{entry.title}</span>
                    <span className="text-ui-xs text-foreground-subtle">
                      {entry.role} · {entry.listings} listings · {entry.candidates} candidates
                    </span>
                  </button>
                </li>
              ))}
              {damaged > 0 ? <li className="text-ui-xs text-warning">{damaged} workspace files could not be read and were left unchanged.</li> : null}
            </ul>
            <Input aria-label="New workspace title" placeholder="New workspace title" value={newTitle} maxLength={300} onChange={(event) => setNewTitle(event.target.value)} />
            <label className="flex flex-col gap-1 text-ui-xs">
              Role
              <Select value={toSelectValue(newRole)} onValueChange={(value) => setNewRole(fromSelectValue(value) as CareerRole)}>
                <SelectTrigger aria-label="Role" className="justify-between">
                  <SelectValue placeholder="Select a role" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="jobseeker">Jobseeker</SelectItem>
                  <SelectItem value="employer">Employer</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !newTitle.trim()}
              data-testid="career-workspace-create"
              onClick={() =>
                void run(async () => {
                  const created = await service!.createWorkspace({ ...project, title: newTitle, role: newRole, today: localToday() });
                  setNewTitle("");
                  return created;
                }, "Career workspace created.")
              }
            >
              Create workspace
            </Button>
          </div>
          {workspace ? (
            <div className="flex min-w-0 flex-col gap-4" data-testid="career-workspace-view" data-workspace-id={workspace.id} data-role={workspace.role}>
              <h3 className="break-words text-ui-lg font-medium">
                {workspace.title} <Badge variant="outline">{workspace.role === "jobseeker" ? "Jobseeker" : "Employer"}</Badge>
              </h3>

              <section className="flex flex-col gap-1" aria-label="Goals">
                <h4 className="text-ui-sm font-medium">Your goals</h4>
                <ul className="flex flex-col gap-1" data-testid="career-goals">
                  {workspace.goals.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-2 text-ui-sm" data-goal-id={entry.id}>
                      <span className="flex-1 break-words">{entry.text}</span>
                      <Button size="xs" variant="ghost" aria-label={`Remove goal ${entry.text}`} disabled={busy} onClick={() => void run(() => service!.removeGoal({ ...ref(workspace.id), goalId: entry.id }))}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="flex gap-2">
                  <Input aria-label="New goal" placeholder="New goal" value={goal} maxLength={300} onChange={(event) => setGoal(event.target.value)} />
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !goal.trim()}
                    data-testid="career-goal-add"
                    onClick={() =>
                      void run(() => service!.saveGoal({ ...ref(workspace.id), goal: { id: nextId("goal", workspace.goals), text: goal.trim() } }), "Goal added.").then((ok) => {
                        if (ok) setGoal("");
                      })
                    }
                  >
                    Add goal
                  </Button>
                </div>
              </section>

              <section className="flex flex-col gap-2" aria-label="Sources">
                <h4 className="text-ui-sm font-medium">Selected files (sources)</h4>
                <ul className="flex flex-col gap-1" data-testid="career-sources">
                  {workspace.sources.map((entry) => (
                    <li key={entry.id} className="flex flex-wrap items-center gap-2 text-ui-sm" data-source-id={entry.id} data-status={entry.status}>
                      <span className="flex-1 break-words">
                        {entry.label} · {entry.path} · {CAREER_SOURCE_KIND_LABELS[entry.kind]}
                      </span>
                      <Badge variant={entry.status === "ok" ? "outline" : "secondary"}>{entry.status === "ok" ? "Unchanged" : entry.status === "changed" ? "Changed since added" : "Missing"}</Badge>
                      <Button size="xs" variant="ghost" aria-label={`Remove source ${entry.label}`} disabled={busy} onClick={() => void run(() => service!.removeSource({ ...ref(workspace.id), sourceId: entry.id }), "Source removed; its evidence is withdrawn.")}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <Input aria-label="Source label" placeholder="Source label" value={source.label} maxLength={300} onChange={(event) => setSource({ ...source, label: event.target.value })} />
                  <Input aria-label="Source path" placeholder="path/inside/project.md" value={source.path} maxLength={500} onChange={(event) => setSource({ ...source, path: event.target.value })} />
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Source kind
                    <Select value={toSelectValue(source.kind)} onValueChange={(value) => setSource({ ...source, kind: fromSelectValue(value) as CareerSourceKind })}>
                      <SelectTrigger aria-label="Source kind" className="justify-between">
                        <SelectValue placeholder="Select a source kind" />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(CAREER_SOURCE_KIND_LABELS) as CareerSourceKind[]).map((kind) => (
                          <SelectItem key={kind} value={kind}>
                            {CAREER_SOURCE_KIND_LABELS[kind]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                </div>
                <div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !source.label.trim() || !source.path.trim()}
                    data-testid="career-source-add"
                    onClick={() =>
                      void run(
                        () => service!.addSource({ ...ref(workspace.id), source: { id: nextId("src", workspace.sources), label: source.label.trim(), path: source.path.trim(), kind: source.kind } }),
                        "Source added.",
                      ).then((ok) => {
                        if (ok) setSource({ label: "", path: "", kind: "listing" });
                      })
                    }
                  >
                    Add source
                  </Button>
                </div>
              </section>

              <section className="flex flex-col gap-2" aria-label="Listings">
                <div className="flex items-center justify-between">
                  <h4 className="text-ui-sm font-medium">Job listings and their criteria</h4>
                  <Button size="xs" variant="outline" disabled={busy} data-testid="career-listing-add" onClick={() => setListingDraft({ id: nextId("listing", workspace.listings), title: "", checkedOn: localToday(), criteria: [] })}>
                    Add listing
                  </Button>
                </div>
                {listingDraft ? (
                  <ListingForm
                    // Correct on another listing (or Add listing) replaces an open form's contents.
                    key={listingDraft.id}
                    initial={listingDraft}
                    sources={workspace.sources}
                    busy={busy}
                    label={workspace.listings.some((entry) => entry.id === listingDraft.id) ? "Save correction" : "Add"}
                    onCancel={() => setListingDraft(null)}
                    onSave={(draft) =>
                      void run(() => service!.saveListing({ ...ref(workspace.id), listing: draft }), "Listing saved.").then((ok) => {
                        if (ok) setListingDraft(null);
                      })
                    }
                  />
                ) : null}
                <ul className="flex flex-col gap-2" data-testid="career-listings">
                  {workspace.listings.map((listing) => (
                    <li key={listing.id} className="rounded border border-border p-2 text-ui-sm" data-listing-id={listing.id} data-stale={listing.stale ? "true" : "false"}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{listing.title}</span>
                        {listing.stale ? <Badge variant="secondary">Stale: {listing.stale}</Badge> : null}
                        {listing.corrections.length ? <Badge variant="outline">{listing.corrections.length} corrections</Badge> : null}
                        <Button size="xs" variant="ghost" disabled={busy} aria-label={`Correct ${listing.title}`} onClick={() => setListingDraft({ id: listing.id, title: listing.title, ...(listing.source ? { source: listing.source } : {}), ...(listing.postedOn ? { postedOn: listing.postedOn } : {}), ...(listing.closesOn ? { closesOn: listing.closesOn } : {}), checkedOn: listing.checkedOn, criteria: listing.criteria })}>
                          Correct
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          aria-label={`Remove listing ${listing.title}`}
                          data-testid={`career-listing-remove-${listing.id}`}
                          onClick={() => void run(() => service!.removeListing({ ...ref(workspace.id), listingId: listing.id }), "Listing removed.")}
                        >
                          Remove
                        </Button>
                      </div>
                      <ul className="mt-1 flex flex-col gap-0.5" data-testid={`career-criteria-${listing.id}`}>
                        {listing.criteria.map((criterion) => (
                          <li key={criterion.id} className="text-ui-xs text-foreground-subtle" data-criterion-id={criterion.id}>
                            {criterion.text} ({CAREER_CRITERION_KIND_LABELS[criterion.kind]})
                          </li>
                        ))}
                      </ul>
                      {listing.corrections.length ? (
                        <details className="text-ui-xs text-foreground-subtle">
                          <summary className="cursor-pointer">{listing.corrections.length} corrections</summary>
                          <ul>
                            {listing.corrections.map((entry, index) => (
                              <li key={index}>
                                {new Date(entry.at).toLocaleString()}: {entry.field} “{entry.from || "—"}” → “{entry.to || "—"}”
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-col gap-2" aria-label="Candidates">
                <h4 className="text-ui-sm font-medium">Candidates</h4>
                <ul className="flex flex-col gap-1" data-testid="career-candidates">
                  {workspace.candidates.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-2 text-ui-sm" data-candidate-id={entry.id}>
                      <span className="flex-1 break-words">{entry.label}</span>
                      {workspace.role === "employer" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={`Remove candidate ${entry.label}`}
                          disabled={busy}
                          onClick={() => void run(() => service!.removeCandidate({ ...ref(workspace.id), candidateId: entry.id }), "Candidate removed.")}
                        >
                          Remove
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {workspace.role === "employer" ? (
                  <div className="flex gap-2">
                    <Input aria-label="Candidate label" placeholder="Candidate label" value={candidateLabel} maxLength={300} onChange={(event) => setCandidateLabel(event.target.value)} />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !candidateLabel.trim()}
                      data-testid="career-candidate-add"
                      onClick={() =>
                        void run(() => service!.saveCandidate({ ...ref(workspace.id), candidate: { id: nextId("cand", workspace.candidates), label: candidateLabel.trim(), sources: [] } }), "Candidate added.").then((ok) => {
                          if (ok) setCandidateLabel("");
                        })
                      }
                    >
                      Add candidate
                    </Button>
                  </div>
                ) : null}
              </section>

              {workspace.role === "employer" ? (
                <section className="flex flex-col gap-2" aria-label="Reviewers">
                  <h4 className="text-ui-sm font-medium">Reviewers</h4>
                  <ul className="flex flex-col gap-1" data-testid="career-members">
                    {workspace.members.map((entry) => (
                      <li key={entry.id} className="flex items-center gap-2 text-ui-sm" data-member-id={entry.id} data-status={entry.status}>
                        <span className="flex-1 break-words">
                          {entry.name} · {CAREER_MEMBER_ROLE_LABELS[entry.role]}
                        </span>
                        <Badge variant={entry.status === "active" ? "outline" : "secondary"}>{entry.status === "active" ? "Active" : "Access revoked"}</Badge>
                        {entry.status === "active" ? (
                          <Button size="xs" variant="ghost" aria-label={`Revoke ${entry.name}`} disabled={busy} onClick={() => void run(() => service!.revokeMember({ ...ref(workspace.id), memberId: entry.id }), "Access revoked; their unconfirmed evidence is withdrawn.")}>
                            Revoke
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  <div className="flex gap-2">
                    <Input aria-label="Member name" placeholder="Member name" value={member.name} maxLength={300} onChange={(event) => setMember({ ...member, name: event.target.value })} />
                    <Select value={toSelectValue(member.role)} onValueChange={(value) => setMember({ ...member, role: fromSelectValue(value) as CareerMemberRole })}>
                      <SelectTrigger aria-label="Member role" className="justify-between">
                        <SelectValue placeholder="Select a member role" />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(CAREER_MEMBER_ROLE_LABELS) as CareerMemberRole[]).map((role) => (
                          <SelectItem key={role} value={role}>
                            {CAREER_MEMBER_ROLE_LABELS[role]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !member.name.trim()}
                      data-testid="career-member-add"
                      onClick={() =>
                        void run(() => service!.addMember({ ...ref(workspace.id), member: { id: nextId("mem", workspace.members), name: member.name.trim(), role: member.role } }), "Reviewer added.").then((ok) => {
                          if (ok) setMember({ name: "", role: "reviewer" });
                        })
                      }
                    >
                      Add reviewer
                    </Button>
                  </div>
                </section>
              ) : null}

              <section className="flex flex-col gap-2" aria-label="Evidence">
                <h4 className="text-ui-sm font-medium">Evidence (cited from your files)</h4>
                <ul className="flex flex-col gap-2" data-testid="career-evidence-list">
                  {workspace.evidence.map((entry) => {
                    const sourceEntry = workspace.sources.find((item) => item.id === entry.source);
                    return (
                      <li key={entry.id} className="rounded border border-border p-2 text-ui-sm" data-evidence-id={entry.id} data-state={entry.state}>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">{CAREER_EVIDENCE_STATE_LABELS[entry.state]}</Badge>
                          <Badge variant="secondary">{CAREER_UNCERTAINTY_LABELS[entry.uncertainty]}</Badge>
                          <span className="text-ui-xs text-foreground-subtle">
                            {sourceEntry?.path ?? entry.source}
                            {entry.by ? ` · by ${workspace.members.find((item) => item.id === entry.by)?.name ?? entry.by}` : ""}
                            {entry.withdrawn ? ` · ${entry.withdrawn.reason}` : ""}
                          </span>
                        </div>
                        <p className="mt-1 break-words">{entry.quote ? `“${entry.quote}”` : "The quote is withheld while its source is missing."}</p>
                        {entry.note ? <p className="text-ui-xs text-foreground-subtle">{entry.note}</p> : null}
                        <div className="mt-1 flex flex-wrap gap-1">
                          {entry.state === "suggested" ? (
                            <>
                              <Button size="xs" variant="outline" disabled={busy} aria-label={`Accept evidence ${entry.id}`} onClick={() => void run(() => service!.reviewEvidence({ ...ref(workspace.id), evidenceId: entry.id, accept: true, ...(workspace.role === "employer" ? { by: decision.by || activeMemberId } : {}) }), "Evidence accepted.")}>
                                Accept
                              </Button>
                              <Button size="xs" variant="ghost" disabled={busy} aria-label={`Reject evidence ${entry.id}`} onClick={() => void run(() => service!.reviewEvidence({ ...ref(workspace.id), evidenceId: entry.id, accept: false, ...(workspace.role === "employer" ? { by: decision.by || activeMemberId } : {}) }), "Suggestion rejected.")}>
                                Reject
                              </Button>
                            </>
                          ) : null}
                          {entry.state === "withdrawn" && entry.withdrawn?.reason === "membership-revoked" ? (
                            <Button size="xs" variant="outline" disabled={busy} aria-label={`Confirm evidence ${entry.id}`} onClick={() => void run(() => service!.reviewEvidence({ ...ref(workspace.id), evidenceId: entry.id, accept: true, ...(workspace.role === "employer" ? { by: decision.by || activeMemberId } : {}) }), "Evidence confirmed; it counts again.")}>
                              Confirm
                            </Button>
                          ) : null}
                          <Button size="xs" variant="ghost" disabled={busy} aria-label={`Remove evidence ${entry.id}`} onClick={() => void run(() => service!.removeEvidence({ ...ref(workspace.id), evidenceId: entry.id }), "Evidence removed.")}>
                            Remove
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <div className="grid grid-cols-1 gap-2 rounded border border-border p-2 sm:grid-cols-2" data-testid="career-evidence-form">
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Listing
                    <Select value={toSelectValue(evidence.listing)} onValueChange={(value) => setEvidence({ ...evidence, listing: fromSelectValue(value), criterion: "" })}>
                      <SelectTrigger aria-label="Evidence listing" className="justify-between">
                        <SelectValue placeholder="Choose a listing" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a listing</SelectItem>
                        {workspace.listings.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Criterion
                    <Select value={toSelectValue(evidence.criterion)} onValueChange={(value) => setEvidence({ ...evidence, criterion: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Evidence criterion" className="justify-between">
                        <SelectValue placeholder="Choose a criterion" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a criterion</SelectItem>
                        {(workspace.listings.find((entry) => entry.id === evidence.listing)?.criteria ?? []).map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.text}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Candidate
                    <Select value={toSelectValue(evidence.candidate)} onValueChange={(value) => setEvidence({ ...evidence, candidate: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Evidence candidate" className="justify-between">
                        <SelectValue placeholder="Choose a candidate" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a candidate</SelectItem>
                        {workspace.candidates.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Source
                    <Select value={toSelectValue(evidence.source)} onValueChange={(value) => setEvidence({ ...evidence, source: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Evidence source" className="justify-between">
                        <SelectValue placeholder="Choose a source" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a source</SelectItem>
                        {workspace.sources.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Uncertainty
                    <Select value={toSelectValue(evidence.uncertainty)} onValueChange={(value) => setEvidence({ ...evidence, uncertainty: fromSelectValue(value) as CareerUncertainty })}>
                      <SelectTrigger aria-label="Evidence uncertainty" className="justify-between">
                        <SelectValue placeholder="Select an uncertainty" />
                      </SelectTrigger>
                      <SelectContent>
                        {CAREER_UNCERTAINTIES.map((uncertainty) => (
                          <SelectItem key={uncertainty} value={uncertainty}>
                            {CAREER_UNCERTAINTY_LABELS[uncertainty]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  {workspace.role === "employer" ? (
                    <label className="flex flex-col gap-1 text-ui-xs">
                      Member
                      <Select value={toSelectValue(evidence.by)} onValueChange={(value) => setEvidence({ ...evidence, by: fromSelectValue(value) })}>
                        <SelectTrigger aria-label="Evidence member" className="justify-between">
                          <SelectValue placeholder="Choose the member" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={toSelectValue("")}>Choose the member</SelectItem>
                          {workspace.members.map((entry) => (
                            <SelectItem key={entry.id} value={entry.id}>
                              {entry.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                  ) : null}
                  <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
                    Quote
                    <Input aria-label="Quote" value={evidence.quote} maxLength={1000} onChange={(event) => setEvidence({ ...evidence, quote: event.target.value })} />
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
                    Note
                    <Input aria-label="Note" value={evidence.note ?? ""} maxLength={1000} onChange={(event) => setEvidence({ ...evidence, note: event.target.value || undefined })} />
                  </label>
                  <div className="sm:col-span-2">
                    <Button
                      size="xs"
                      disabled={busy || !evidence.listing || !evidence.criterion || !evidence.candidate || !evidence.source || !evidence.quote.trim()}
                      data-testid="career-evidence-save"
                      onClick={() => {
                        const id = nextId("ev", workspace.evidence);
                        const { by, ...input } = evidence;
                        void run(
                          () =>
                            service!.saveEvidence({
                              ...ref(workspace.id),
                              evidence: { ...input, id },
                              ...(workspace.role === "employer" ? { by } : {}),
                            }),
                          "Evidence recorded.",
                        ).then((ok) => {
                          // Clear only the saved quote and note, from the current form: choices made
                          // while the save was in flight are kept, never reset to the click's values.
                          if (ok)
                            setEvidence((current) =>
                              current.quote === evidence.quote ? { ...current, id: "", quote: "", note: undefined } : current,
                            );
                        });
                      }}
                    >
                      Record evidence
                    </Button>
                  </div>
                </div>
              </section>

              <section className="flex flex-col gap-2" aria-label="Assessments">
                <h4 className="text-ui-sm font-medium">Matches: criteria, evidence, missing facts and uncertainty</h4>
                <p className="text-ui-xs text-foreground-subtle">There is no score and no ranking. The criteria and the evidence behind them are shown so a human can decide.</p>
                <ul className="flex flex-col gap-2" data-testid="career-assessments">
                  {workspace.assessments.map((assessment) => {
                    const listing = workspace.listings.find((entry) => entry.id === assessment.listing);
                    const candidate = workspace.candidates.find((entry) => entry.id === assessment.candidate);
                    return (
                      <li key={`${assessment.listing}-${assessment.candidate}`} className="rounded border border-border p-2 text-ui-sm" data-testid={`career-assessment-${assessment.listing}-${assessment.candidate}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {listing?.title ?? assessment.listing} · {candidate?.label ?? assessment.candidate}
                          </span>
                          <span className="text-ui-xs text-foreground-subtle" data-testid="career-counts">
                            required met {assessment.counts.required.met}, uncertain {assessment.counts.required.uncertain}, missing {assessment.counts.required.missing}; preferred met{" "}
                            {assessment.counts.preferred.met}, uncertain {assessment.counts.preferred.uncertain}, missing {assessment.counts.preferred.missing}
                          </span>
                          {assessment.stale ? <Badge variant="secondary">Stale: {assessment.stale}</Badge> : null}
                        </div>
                        <ul className="mt-1 flex flex-col gap-1">
                          {assessment.criteria.map((criterion) => (
                            <li key={criterion.id} className="text-ui-xs" data-criterion-id={criterion.id} data-status={criterion.status}>
                              <span className="font-medium">{criterion.text}</span> ({CAREER_CRITERION_KIND_LABELS[criterion.kind]}):{" "}
                              {criterion.status === "met" ? "Met" : criterion.status === "uncertain" ? "Uncertain" : "No evidence yet"}
                              {criterion.reasons.map((reason, index) => (
                                <span key={index} className="block text-foreground-subtle">
                                  {reason}
                                </span>
                              ))}
                              {criterion.evidence.map((id) => {
                                const entry = workspace.evidence.find((item) => item.id === id);
                                if (!entry?.quote) return null;
                                const sourceEntry = workspace.sources.find((item) => item.id === entry.source);
                                return (
                                  <span key={id} className="block break-words text-foreground-subtle">
                                    “{entry.quote}” ({sourceEntry?.path ?? entry.source}
                                    {entry.state === "unverified" ? ", not found in the current file" : ""}
                                    {entry.uncertainty !== "none" ? `, ${CAREER_UNCERTAINTY_LABELS[entry.uncertainty].toLowerCase()}` : ""})
                                  </span>
                                );
                              })}
                            </li>
                          ))}
                        </ul>
                        {assessment.withheld.length ? (
                          <ul className="mt-1 flex flex-col gap-0.5 text-ui-xs text-foreground-subtle" data-testid="career-withheld">
                            {assessment.withheld.map((entry) => (
                              <li key={entry.id}>
                                Withheld: {entry.reason}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <p className="mt-1 text-ui-xs" data-testid="career-decision-line">
                          {assessment.decision
                            ? `Human decision: ${CAREER_DECISION_LABELS[assessment.decision.decision]} (${new Date(assessment.decision.at).toLocaleString()}${
                                assessment.decision.by ? `, by ${workspace.members.find((item) => item.id === assessment.decision!.by)?.name ?? assessment.decision.by}` : ""
                              })${assessment.decision.reason ? `: ${assessment.decision.reason}` : ""}`
                            : "Human decision: none recorded yet."}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </section>

              <section className="flex flex-col gap-2" aria-label="Decisions">
                <h4 className="text-ui-sm font-medium">Your decision</h4>
                <div className="grid grid-cols-1 gap-2 rounded border border-border p-2 sm:grid-cols-2" data-testid="career-decision-form">
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Listing
                    <Select value={toSelectValue(decision.listing)} onValueChange={(value) => setDecision({ ...decision, listing: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Decision listing" className="justify-between">
                        <SelectValue placeholder="Choose a listing" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a listing</SelectItem>
                        {workspace.listings.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Candidate
                    <Select value={toSelectValue(decision.candidate)} onValueChange={(value) => setDecision({ ...decision, candidate: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Decision candidate" className="justify-between">
                        <SelectValue placeholder="Choose a candidate" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose a candidate</SelectItem>
                        {workspace.candidates.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Decision
                    <Select value={toSelectValue(decision.decision)} onValueChange={(value) => setDecision({ ...decision, decision: fromSelectValue(value) as CareerDecisionKind })}>
                      <SelectTrigger aria-label="Decision" className="justify-between">
                        <SelectValue placeholder="Choose" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>Choose</SelectItem>
                        {(workspace.role === "jobseeker" ? JOBSEEKER_DECISIONS : EMPLOYER_DECISIONS).map((value) => (
                          <SelectItem key={value} value={value}>
                            {CAREER_DECISION_LABELS[value]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  {workspace.role === "employer" ? (
                    <label className="flex flex-col gap-1 text-ui-xs">
                      Member
                      <Select value={toSelectValue(decision.by)} onValueChange={(value) => setDecision({ ...decision, by: fromSelectValue(value) })}>
                        <SelectTrigger aria-label="Decision member" className="justify-between">
                          <SelectValue placeholder="Choose the member" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={toSelectValue("")}>Choose the member</SelectItem>
                          {workspace.members.map((entry) => (
                            <SelectItem key={entry.id} value={entry.id}>
                              {entry.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                  ) : null}
                  <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
                    Reason
                    <Input aria-label="Decision reason" value={decision.reason} maxLength={1000} onChange={(event) => setDecision({ ...decision, reason: event.target.value })} />
                  </label>
                  <div className="sm:col-span-2">
                    <Button
                      size="xs"
                      disabled={busy || !decision.listing || !decision.candidate || !decision.decision}
                      data-testid="career-decision-save"
                      onClick={() =>
                        void run(
                          () =>
                            service!.recordDecision({
                              ...ref(workspace.id),
                              listingId: decision.listing,
                              candidateId: decision.candidate,
                              decision: decision.decision as CareerDecisionKind,
                              reason: decision.reason,
                              ...(workspace.role === "employer" ? { by: decision.by || activeMemberId } : {}),
                            }),
                          "Decision recorded. Only you change it.",
                        ).then((ok) => {
                          if (ok)
                            setDecision((current) =>
                              current.reason === decision.reason ? { ...current, decision: "", reason: "" } : current,
                            );
                        })
                      }
                    >
                      Record decision
                    </Button>
                  </div>
                </div>
                <ul className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" data-testid="career-decision-history">
                  {workspace.decisions.map((entry) => (
                    <li key={entry.id} data-decision-id={entry.id} data-decision={entry.decision}>
                      {CAREER_DECISION_LABELS[entry.decision]} · {entry.listing} · {entry.candidate}
                      {entry.by ? ` · by ${workspace.members.find((item) => item.id === entry.by)?.name ?? entry.by}${workspace.members.find((item) => item.id === entry.by)?.status === "revoked" ? " (access later revoked)" : ""}` : ""}
                      {entry.reason ? ` · ${entry.reason}` : ""} · {new Date(entry.at).toLocaleString()}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-col gap-2 border-t border-border pt-3" aria-label="Drafts">
                <h4 className="text-ui-sm font-medium">Drafts (prepared for your review)</h4>
                <p className="text-ui-xs text-foreground-subtle">
                  Each draft is prepared from the workspace as it is now and saved only when you choose a file. Orvlet never submits an application, never sends
                  outreach and never writes to a calendar; those keep their own approvals in their own places.
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Draft listing
                    <Select value={toSelectValue(draftTarget.listing)} onValueChange={(value) => setDraftTarget({ ...draftTarget, listing: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Draft listing" className="justify-between">
                        <SelectValue placeholder="First listing" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>First listing</SelectItem>
                        {workspace.listings.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-ui-xs">
                    Draft candidate
                    <Select value={toSelectValue(draftTarget.candidate)} onValueChange={(value) => setDraftTarget({ ...draftTarget, candidate: fromSelectValue(value) })}>
                      <SelectTrigger aria-label="Draft candidate" className="justify-between">
                        <SelectValue placeholder="First candidate" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={toSelectValue("")}>First candidate</SelectItem>
                        {workspace.candidates.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  {workspace.role === "employer" ? (
                    <label className="flex flex-col gap-1 text-ui-xs">
                      Draft member
                      <Select value={toSelectValue(draftTarget.by)} onValueChange={(value) => setDraftTarget({ ...draftTarget, by: fromSelectValue(value) })}>
                        <SelectTrigger aria-label="Draft member" className="justify-between">
                          <SelectValue placeholder="First active reviewer" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={toSelectValue("")}>First active reviewer</SelectItem>
                          {workspace.members.map((entry) => (
                            <SelectItem key={entry.id} value={entry.id}>
                              {entry.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {workspace.role === "jobseeker" ? (
                    <>
                      <Button size="sm" variant="outline" disabled={busy} data-testid="career-draft-application" onClick={() => void prepare("application")}>
                        Prepare application draft
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy} data-testid="career-draft-practice" onClick={() => void prepare("interview-practice")}>
                        Prepare interview practice
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" variant="outline" disabled={busy} data-testid="career-draft-outreach" onClick={() => void prepare("outreach")}>
                        Prepare outreach draft
                      </Button>
                      <label className="flex items-center gap-1 text-ui-xs">
                        Proposed date
                        <Input type="date" aria-label="Proposed date" value={proposalDate} onChange={(event) => setProposalDate(event.target.value)} />
                      </label>
                      <Button size="sm" variant="outline" disabled={busy} data-testid="career-draft-proposal" onClick={() => void prepare("interview-proposal")}>
                        Prepare interview proposal
                      </Button>
                    </>
                  )}
                </div>
                {draftKind ? (
                  <div className="flex flex-col gap-2" data-testid="career-draft">
                    <p className="text-ui-xs text-foreground-subtle" data-testid="career-draft-note">
                      {draftKind.note}
                    </p>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border p-2 text-ui-xs" data-testid="career-draft-text">
                      {draftKind.text}
                    </pre>
                    <div className="flex gap-2">
                      <Button size="sm" disabled={busy} data-testid="career-draft-save" onClick={() => void saveDraft()}>
                        Save draft as a file…
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDraftKind(null)}>
                        Discard
                      </Button>
                    </div>
                  </div>
                ) : null}
              </section>

              <div className="flex justify-end gap-2 border-t border-border pt-3">
                {confirmDelete ? (
                  <>
                    <span className="text-ui-sm">Delete this career workspace?</span>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                      Keep
                    </Button>
                    <Button size="sm" variant="destructive" disabled={busy} data-testid="career-workspace-delete-confirm" onClick={() => void removeWorkspace()}>
                      Delete workspace
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="career-workspace-delete" onClick={() => setConfirmDelete(true)}>
                    Delete workspace…
                  </Button>
                )}
              </div>
            </div>
          ) : null}
        </div>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="career-error">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
