/* oxlint-disable eslint(max-lines) -- One review dialog owns the connector list, the explicit encounter selection, the running review and the clinician's decisions so each step re-reads the same Local Host owner. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Advisory encounter reviews of a local project (specs/encounter-review.md, row 1535): read-only FHIR
// connectors, an explicitly selected encounter and notes, a guideline file and checkpoint from the
// project, cited findings with uncertainty, and the clinician's acknowledge / correct / dismiss
// decisions bound to the reviewed revision. The Local Host owns every connector and review; this
// dialog only asks it. Nothing here writes to the record, diagnoses, prescribes or orders.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  EncounterConnectorView,
  EncounterGuidelineView,
  EncounterReviewSummary,
  EncounterReviewView,
  EncounterSelectionView,
  IEncounterReviewService,
} from "@orvlet/services";
import {
  ADVISORY_NOTICE,
  DECISION_LABELS,
  FINDING_OUTCOME_LABELS,
  QUARANTINE_LABELS,
  REVIEW_OUTCOME_LABELS,
  type DecisionAction,
  type EncounterFinding,
} from "@orvlet/shared/encounter-review";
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
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

const sectionClass = "flex flex-col gap-2 rounded-md border border-border p-3";

const STATUS_LABELS: Record<EncounterReviewSummary["status"], string> = {
  running: "Running",
  complete: "Complete",
  failed: "Failed",
  cancelled: "Cancelled",
  revoked: "Access revoked",
};

function FindingCard({
  finding,
  view,
  busy,
  onDecide,
}: {
  finding: EncounterFinding;
  view: EncounterReviewView;
  busy: boolean;
  onDecide: (action: DecisionAction, text: string) => void;
}) {
  const [text, setText] = useState("");
  const current = view.current[finding.id];
  const history = view.review.decisions.filter((decision) => decision.findingId === finding.id);
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-2" data-testid="encounter-finding" data-outcome={finding.outcome}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={finding.outcome === "concern" || finding.outcome === "not-checked" ? "destructive" : "secondary"}>{FINDING_OUTCOME_LABELS[finding.outcome]}</Badge>
        <span className="text-ui-sm font-medium text-foreground">{finding.title}</span>
        <Badge variant="outline">Uncertainty: {finding.uncertainty.level}</Badge>
        {current ? <Badge variant="outline" data-testid="encounter-finding-decision">{DECISION_LABELS[current.action]}</Badge> : null}
      </div>
      <p className="text-ui-sm text-foreground">{finding.message}</p>
      {finding.advice ? <p className="text-ui-sm text-foreground-subtle">Guideline wording: {finding.advice}</p> : null}
      <p className="text-ui-caption text-foreground-subtle">
        {`${finding.guideline.id} ${finding.guideline.version}, section ${finding.guideline.sectionId} ${finding.guideline.sectionTitle}: “${finding.guideline.excerpt}”`}
      </p>
      {finding.evidence.map((entry, index) => (
        <p key={`${entry.reference}:${index}`} className="text-ui-caption text-foreground-subtle">
          <span className="font-mono">{entry.reference}</span>
          {entry.text === null ? " (withheld while access is revoked)" : ` ${entry.text}`}
        </p>
      ))}
      {finding.uncertainty.reasons.length ? (
        <ul className="list-disc pl-5 text-ui-caption text-foreground-subtle">
          {finding.uncertainty.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}
      {view.actionable ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onDecide("acknowledge", text)} data-testid="encounter-acknowledge">
            Acknowledge
          </Button>
          <Input className="min-w-56 flex-1" placeholder="Correction, or reason for dismissing" value={text} onChange={(event) => setText(event.target.value)} data-testid="encounter-decision-text" />
          <Button size="sm" variant="outline" disabled={busy || !text.trim()} onClick={() => onDecide("correct", text)} data-testid="encounter-correct">
            Correct
          </Button>
          <Button size="sm" variant="outline" disabled={busy || !text.trim()} onClick={() => onDecide("dismiss", text)} data-testid="encounter-dismiss">
            Dismiss
          </Button>
        </div>
      ) : null}
      {history.length ? (
        <ul className="text-ui-caption text-foreground-subtle" data-testid="encounter-decision-history">
          {history.map((decision) => (
            <li key={decision.id}>{`${new Date(decision.at).toLocaleString()} · ${DECISION_LABELS[decision.action]}${decision.text ? `: ${decision.text}` : ""}`}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function EncounterReviewDialog({ target, onClose }: { target: ProjectAuthoringTarget; onClose: () => void }) {
  const service: IEncounterReviewService | null = useOptionalBaseWorkspaceServices()?.encounterReviewService ?? null;
  const project = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };
  const [connectors, setConnectors] = useState<EncounterConnectorView[]>([]);
  const [newConnector, setNewConnector] = useState({ title: "", baseUrl: "" });
  const [pick, setPick] = useState({ connectorId: "", patientId: "", encounterId: "" });
  const [selection, setSelection] = useState<EncounterSelectionView | null>(null);
  const [selectedNotes, setSelectedNotes] = useState<string[]>([]);
  const [guidelinePath, setGuidelinePath] = useState("");
  const [guideline, setGuideline] = useState<EncounterGuidelineView | null>(null);
  const [checkpointId, setCheckpointId] = useState("");
  const [reviews, setReviews] = useState<EncounterReviewSummary[]>([]);
  const [damaged, setDamaged] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<EncounterReviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  const run = async <T,>(operation: () => Promise<T>, done?: string): Promise<T | null> => {
    setBusy(true);
    setError(null);
    try {
      const result = await operation();
      if (done) toast(done);
      return result;
    } catch (runError) {
      if (live.current) setError(errorText(runError));
      return null;
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const [nextConnectors, listed] = await Promise.all([service.listConnectors(), service.listReviews(project)]);
      if (!live.current) return;
      setConnectors(nextConnectors);
      setPick((value) => (value.connectorId || !nextConnectors[0] ? value : { ...value, connectorId: nextConnectors[0].id }));
      setReviews(listed.reviews);
      setDamaged(listed.damaged);
    } catch (listError) {
      if (live.current) setError(errorText(listError));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.workspacePath, target.workspaceIdentity]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Load the selected review; while it runs, wait on the Host for it to settle.
  useEffect(() => {
    if (!service || !selected) {
      setView(null);
      return;
    }
    let active = true;
    const load = async (waitMs?: number) => {
      try {
        const next = await service.getReview({ ...project, reviewId: selected, ...(waitMs ? { waitMs } : {}) });
        if (!active || !live.current) return;
        setView(next);
        if (next.review.status === "running") void load(5_000);
        else void refresh();
      } catch (loadError) {
        if (active && live.current) setError(errorText(loadError));
      }
    };
    void load();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, selected]);

  const reviewRef = () => ({ ...project, reviewId: view!.review.id });
  const review = view?.review ?? null;
  const findings = review?.findings ?? [];
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="max-h-[88vh] max-w-4xl overflow-y-auto" data-testid="encounter-review-dialog">
        <DialogHeader>
          <DialogTitle>Encounter review</DialogTitle>
          <DialogDescription>
            Check selected notes of one encounter against a guideline file from this project. Findings are cited and advisory; a clinician acknowledges, corrects or dismisses each one.
          </DialogDescription>
        </DialogHeader>
        <p className="text-ui-sm text-foreground-subtle" data-testid="encounter-advisory-notice">
          {ADVISORY_NOTICE} The record server is only read. Synthetic test data establishes interface behavior, not clinical validity.
        </p>
        {!service ? <p className="text-ui-sm">Encounter reviews are available in the desktop app for local projects.</p> : null}
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="encounter-error">
            {error}
          </p>
        ) : null}

        <section className={sectionClass} aria-label="Record connectors">
          <h3 className="text-ui-base font-medium text-foreground">Record connectors (FHIR R4, read-only)</h3>
          {connectors.map((connector) => (
            <div key={connector.id} className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid="encounter-connector">
              <span className="text-foreground">{connector.title}</span>
              <span className="font-mono text-ui-caption text-foreground-subtle">{connector.baseUrl}</span>
              <Badge variant={connector.enabled ? "secondary" : "destructive"}>{connector.enabled ? "Enabled" : "Access revoked"}</Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="encounter-connector-toggle"
                onClick={async () => {
                  const next = await run(() => service!.setConnectorEnabled({ connectorId: connector.id, enabled: !connector.enabled }), connector.enabled ? "Access revoked." : "Connector enabled.");
                  if (next) setConnectors(next);
                  void refresh();
                }}
              >
                {connector.enabled ? "Revoke access" : "Enable"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={async () => {
                  const next = await run(() => service!.removeConnector({ connectorId: connector.id }), "Connector removed.");
                  if (next) setConnectors(next);
                }}
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Input className="w-44" placeholder="Name" value={newConnector.title} onChange={(event) => setNewConnector({ ...newConnector, title: event.target.value })} data-testid="encounter-connector-title" />
            <Input className="min-w-64 flex-1" placeholder="FHIR base URL, e.g. https://fhir.example.org/r4" value={newConnector.baseUrl} onChange={(event) => setNewConnector({ ...newConnector, baseUrl: event.target.value })} data-testid="encounter-connector-url" />
            <Button
              size="sm"
              disabled={busy || !service || !newConnector.title.trim() || !newConnector.baseUrl.trim()}
              data-testid="encounter-connector-add"
              onClick={async () => {
                const next = await run(() => service!.addConnector(newConnector), "Connector added.");
                if (next) {
                  setConnectors(next);
                  setNewConnector({ title: "", baseUrl: "" });
                  setPick((value) => (value.connectorId ? value : { ...value, connectorId: next[next.length - 1]?.id ?? "" }));
                }
              }}
            >
              Add connector
            </Button>
          </div>
        </section>

        <section className={sectionClass} aria-label="Encounter selection">
          <h3 className="text-ui-base font-medium text-foreground">Encounter and notes</h3>
          <div className="flex flex-wrap gap-2">
            <Select value={toSelectValue(pick.connectorId)} onValueChange={(value) => setPick((current) => ({ ...current, connectorId: fromSelectValue(value) }))}>
              <SelectTrigger aria-label="Connector" data-testid="encounter-pick-connector" className="justify-between">
                <SelectValue placeholder="Select a connector" />
              </SelectTrigger>
              <SelectContent>
                {connectors.map((connector) => (
                  <SelectItem key={connector.id} value={connector.id}>
                    {connector.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input className="w-40" placeholder="Patient id" value={pick.patientId} onChange={(event) => setPick({ ...pick, patientId: event.target.value })} data-testid="encounter-pick-patient" />
            <Input className="w-40" placeholder="Encounter id" value={pick.encounterId} onChange={(event) => setPick({ ...pick, encounterId: event.target.value })} data-testid="encounter-pick-encounter" />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !pick.connectorId || !pick.patientId.trim() || !pick.encounterId.trim()}
              data-testid="encounter-load"
              onClick={async () => {
                const loaded = await run(() => service!.loadEncounter({ connectorId: pick.connectorId, patientId: pick.patientId.trim(), encounterId: pick.encounterId.trim() }));
                setSelection(loaded);
                setSelectedNotes([]);
              }}
            >
              Load encounter
            </Button>
          </div>
          {selection ? (
            <div className="flex flex-col gap-1 text-ui-sm" data-testid="encounter-selection">
              <p className="text-foreground">
                {`${selection.patient.display ?? selection.patient.reference} (${selection.patient.reference}${selection.patient.birthDate ? `, born ${selection.patient.birthDate}` : ""}) · ${selection.encounter.reference} version ${selection.encounter.versionId}`}
                {selection.encounter.start ? ` · ${selection.encounter.start}${selection.encounter.end ? ` to ${selection.encounter.end}` : ""}` : " · no start time"}
              </p>
              {selection.notes.length ? null : <p className="text-foreground-subtle">This encounter has no notes on the server.</p>}
              {selection.notes.map((note) => (
                <label key={note.reference} className="flex items-center gap-2 text-foreground">
                  <input
                    type="checkbox"
                    checked={selectedNotes.includes(note.reference)}
                    onChange={(event) => setSelectedNotes((current) => (event.target.checked ? [...current, note.reference] : current.filter((ref) => ref !== note.reference)))}
                    data-testid="encounter-note-checkbox"
                  />
                  <span>{note.title}</span>
                  <span className="font-mono text-ui-caption text-foreground-subtle">{`${note.reference} v${note.versionId}`}</span>
                  <span className="text-ui-caption text-foreground-subtle">{[note.docStatus, note.date].filter(Boolean).join(" · ")}</span>
                </label>
              ))}
              {selection.excluded.length ? (
                <p className="text-ui-caption text-foreground-subtle" data-testid="encounter-excluded">
                  {`Not shown and never reviewed: ${selection.excluded.map((entry) => `${entry.reference} (${entry.reason})`).join(", ")}`}
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Input className="min-w-64 flex-1" placeholder="Guideline file in this project, e.g. guidelines/visit.json" value={guidelinePath} onChange={(event) => setGuidelinePath(event.target.value)} data-testid="encounter-guideline-path" />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !guidelinePath.trim() || !service}
              data-testid="encounter-guideline-read"
              onClick={async () => {
                const described = await run(() => service!.describeGuideline({ ...project, path: guidelinePath.trim() }));
                setGuideline(described);
                setCheckpointId(described?.checkpoints[0]?.id ?? "");
              }}
            >
              Read guideline
            </Button>
            {guideline ? (
              <Select value={toSelectValue(checkpointId)} onValueChange={(value) => setCheckpointId(fromSelectValue(value))}>
                <SelectTrigger aria-label="Checkpoint" data-testid="encounter-checkpoint" className="justify-between">
                  <SelectValue placeholder="Select a checkpoint" />
                </SelectTrigger>
                <SelectContent>
                  {guideline.checkpoints.map((checkpoint) => (
                    <SelectItem key={checkpoint.id} value={checkpoint.id}>
                      {`${checkpoint.title} (${checkpoint.rules} checks${checkpoint.noteStatuses ? `, ${checkpoint.noteStatuses.join("/")} notes` : ""})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </div>
          {guideline ? <p className="text-ui-caption text-foreground-subtle">{`${guideline.title} · ${guideline.id} ${guideline.version} · ${guideline.citation}`}</p> : null}
          <div>
            <Button
              size="sm"
              disabled={busy || !selection || !selectedNotes.length || !guideline || !checkpointId}
              data-testid="encounter-start"
              onClick={async () => {
                const started = await run(() =>
                  service!.startReview({
                    ...project,
                    connectorId: selection!.connectorId,
                    patientId: selection!.patient.reference.slice("Patient/".length),
                    encounterId: selection!.encounter.reference.slice("Encounter/".length),
                    noteRefs: selectedNotes,
                    guidelinePath: guideline!.path,
                    checkpointId,
                  }),
                );
                if (started) {
                  setSelected(started.reviewId);
                  void refresh();
                }
              }}
            >
              Review selected notes
            </Button>
          </div>
        </section>

        <section className={sectionClass} aria-label="Reviews">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-ui-base font-medium text-foreground">Reviews</h3>
            {reviews.length ? (
              <Select value={toSelectValue(selected ?? "")} onValueChange={(value) => setSelected(fromSelectValue(value) || null)}>
                <SelectTrigger aria-label="Review" data-testid="encounter-review-select" className="justify-between">
                  <SelectValue placeholder="Choose a review" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={toSelectValue("")}>Choose a review</SelectItem>
                  {reviews.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {`${new Date(entry.createdAt).toLocaleString()} · ${entry.patient.display ?? entry.patient.reference} · ${entry.encounter.reference} · ${entry.guideline.checkpointTitle} · ${entry.quarantine ? "Quarantined" : STATUS_LABELS[entry.status]}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="text-ui-sm text-foreground-subtle">No reviews in this project yet.</span>
            )}
            {damaged ? <Badge variant="destructive">{`${damaged} damaged review file${damaged === 1 ? "" : "s"} kept as they are`}</Badge> : null}
          </div>
          {view && review ? (
            <div className="flex flex-col gap-2" data-testid="encounter-review-view" data-status={review.status}>
              <div className="flex flex-wrap items-center gap-2 text-ui-sm">
                <Badge variant={review.status === "complete" ? "secondary" : "destructive"}>{STATUS_LABELS[review.status]}</Badge>
                {view.access === "revoked" ? <Badge variant="destructive">Access revoked: excerpts withheld</Badge> : null}
                <span className="text-foreground">{`${review.patient.display ?? review.patient.reference} · ${review.encounter.reference} · ${review.guideline.title} ${review.guideline.version} · ${review.guideline.checkpointTitle}`}</span>
              </div>
              {review.quarantine ? (
                <p className="text-ui-sm text-destructive" role="status" data-testid="encounter-quarantine">
                  {`Quarantined: ${QUARANTINE_LABELS[review.quarantine.reason]}. ${review.quarantine.detail} These findings are history only and cannot be decided.`}
                </p>
              ) : null}
              {review.failure ? <p className="text-ui-sm text-destructive">{review.failure}</p> : null}
              {view.outcome ? (
                <p className="text-ui-sm text-foreground" data-testid="encounter-outcome" data-outcome={view.outcome}>
                  {`${REVIEW_OUTCOME_LABELS[view.outcome]}. ${view.outcomeSentence ?? ""}`}
                </p>
              ) : null}
              {review.revision ? (
                <p className="text-ui-caption text-foreground-subtle" data-testid="encounter-revision">
                  {`Reviewed revision: ${review.revision.parts.join(", ")}`}
                  {review.lastCheck ? ` · last checked ${new Date(review.lastCheck.at).toLocaleString()}: ${review.lastCheck.result}` : ""}
                </p>
              ) : null}
              {review.excluded.length ? (
                <p className="text-ui-caption text-foreground-subtle">{`Excluded from this review: ${review.excluded.map((entry) => `${entry.reference} (${entry.reason})`).join(", ")}`}</p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {review.status === "running" ? (
                  <Button size="sm" variant="outline" disabled={busy} data-testid="encounter-cancel" onClick={async () => setView((await run(() => service!.cancelReview(reviewRef()), "Review cancelled.")) ?? view)}>
                    Cancel review
                  </Button>
                ) : null}
                {review.status === "complete" ? (
                  <Button size="sm" variant="outline" disabled={busy} data-testid="encounter-check-revision" onClick={async () => setView((await run(() => service!.checkRevision(reviewRef()))) ?? view)}>
                    Check for record changes
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || review.status === "running"}
                  onClick={async () => {
                    if (await run(() => service!.deleteReview(reviewRef()), "Review deleted.")) {
                      setSelected(null);
                      void refresh();
                    }
                  }}
                >
                  Delete review
                </Button>
              </div>
              {findings.map((finding) => (
                <FindingCard
                  key={finding.id}
                  finding={finding}
                  view={view}
                  busy={busy}
                  onDecide={async (action, text) => {
                    const next = await run(() => service!.decideFinding({ ...reviewRef(), findingId: finding.id, action, ...(text.trim() ? { text: text.trim() } : {}), revisionKey: review.revision!.key }), `${DECISION_LABELS[action]}.`);
                    if (next) setView(next);
                    else if (service) setView(await service.getReview(reviewRef()).catch(() => view));
                  }}
                />
              ))}
            </div>
          ) : null}
        </section>
      </DialogContent>
    </Dialog>
  );
}
