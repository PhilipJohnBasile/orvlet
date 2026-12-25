// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Continuing-education records (specs/continuing-education-records.md, row 1525). The person keeps
// records of their own learning on this Mac, exports the evidence they choose, reviews the exact
// payload before it goes to a provider they set up, and sees credits only from that provider's
// signed receipt. The Local Host owns the records; this dialog calls its service and saves exports
// through the platform save dialog. No provider is accredited here: the only adapter is the local
// test provider, and its credits are labelled as test credits.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ContinuingEducationHandoffPayload } from "@orvlet/shared/continuing-education-records";
import type { ContinuingEducationRecordView, ContinuingEducationStateView, IContinuingEducationService } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { AddEvidenceForm, EditRecordForm, EvidenceList, ProviderSection } from "@/continuing-education/ContinuingEducationEvidence.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

const STATE_LABEL = {
  draft: "Draft",
  pending: "Queued, not yet acknowledged",
  submitted: "Submitted, waiting for the provider",
  confirmed: "Credit confirmed by receipt",
  rejected: "Rejected by the provider",
  revoked: "Credit revoked",
} as const;
const CREDIT_LABEL = { none: "No credit", active: "Active", expired: "Expired", revoked: "Revoked" } as const;

export function ContinuingEducationDialog({ onClose }: { onClose: () => void }) {
  const service: IContinuingEducationService | null = useOptionalBaseWorkspaceServices()?.continuingEducationService ?? null;
  const platform = useOptionalPlatform();
  const [state, setState] = useState<ContinuingEducationStateView | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState("");
  const [activity, setActivity] = useState("");
  const [editingRecord, setEditingRecord] = useState<{ question: string; learningActivity: string } | null>(null);
  const [exportIds, setExportIds] = useState<string[] | null>(null);
  const [providerUrl, setProviderUrl] = useState("http://127.0.0.1:");
  const [review, setReview] = useState<{ recordId: string; providerId: string; payload: ContinuingEducationHandoffPayload } | null>(null);
  // Each answer gets a new sequence number, so a repeated sentence still reads as a new answer.
  const [notice, setNotice] = useState<{ text: string; seq: number } | null>(null);
  const setMessage = useCallback((text: string | null) => setNotice((previous) => (text === null ? null : { text, seq: (previous?.seq ?? 0) + 1 })), []);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setState(await service.getState());
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh();
    } catch (runError) {
      setError(errorText(runError));
    } finally {
      setBusy(false);
    }
  };

  const selected: ContinuingEducationRecordView | null = useMemo(
    () => state?.records.find((entry) => entry.record.id === selectedId) ?? null,
    [state, selectedId],
  );
  const record = selected?.record ?? null;
  const editable = record ? record.state === "draft" || record.state === "rejected" : false;
  const chosenForExport = exportIds ?? record?.evidence.filter((item) => !item.containsPatientInformation).map((item) => item.id) ?? [];
  const open = record ? [...record.submissions].reverse().find((entry) => entry.status === "pending" || entry.status === "acknowledged") : undefined;

  const select = (id: string | null) => {
    setSelectedId(id);
    setEditingRecord(null);
    setExportIds(null);
    setReview(null);
    setMessage(null);
  };

  const exportRecord = async () => {
    if (!service || !record) return;
    if (!platform?.saveFile) {
      setError("Saving files is not available here.");
      return;
    }
    const exported = await service.exportRecord({ recordId: record.id, evidenceIds: chosenForExport });
    const bytes = new TextEncoder().encode(exported.text);
    const result = await platform.saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, suggestedName: exported.fileName });
    if (!result.success) {
      toast(result.canceled ? "Export cancelled. Nothing was written." : `The export could not be saved${result.error ? `: ${result.error}` : "."}`);
      return;
    }
    const omitted = exported.omittedEvidenceCount ? ` ${exported.omittedEvidenceCount} evidence item(s) were left out.` : "";
    setMessage(`Exported to ${result.path ?? exported.fileName}.${omitted} Nothing was uploaded.`);
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto" data-testid="ce-dialog">
        <DialogHeader>
          <DialogTitle>Continuing education</DialogTitle>
          <DialogDescription>
            Keep records of your own learning on this Mac, export the evidence you choose, and send reviewed activity to a provider you set up. Orvlet does not
            claim that any provider is accredited. Credits appear only from a provider&apos;s signed receipt.
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm text-muted-foreground">Continuing-education records are available in this Mac&apos;s own window.</p> : null}
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="ce-error">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="text-ui-sm" role="status" data-testid="ce-message" data-seq={notice.seq}>
            {notice.text}
          </p>
        ) : null}

        {state && !record ? (
          <>
            <section className="flex flex-col gap-2 text-ui-sm">
              <h3 className="text-ui-md font-medium">Your records</h3>
              {state.records.length === 0 ? <p className="text-muted-foreground">No records yet.</p> : null}
              <ul className="flex flex-col gap-1" data-testid="ce-record-list">
                {state.records.map((entry) => (
                  <li key={entry.record.id}>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 rounded-md border border-border px-2 py-1 text-left hover:bg-muted"
                      data-record-id={entry.record.id}
                      data-state={entry.record.state}
                      data-credit-status={entry.creditStatus}
                      onClick={() => select(entry.record.id)}
                    >
                      <span className="truncate">{entry.record.question}</span>
                      <Badge variant="secondary">{STATE_LABEL[entry.record.state]}</Badge>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
            <section className="flex flex-col gap-2 text-ui-sm" data-testid="ce-create">
              <h3 className="text-ui-md font-medium">New record</h3>
              <label className="flex flex-col gap-1">
                Question or learning need
                <Textarea data-testid="ce-question" value={question} onChange={(event) => setQuestion(event.target.value)} />
              </label>
              <label className="flex flex-col gap-1">
                Learning activity
                <Textarea data-testid="ce-activity" value={activity} onChange={(event) => setActivity(event.target.value)} />
              </label>
              <div>
                <Button
                  size="sm"
                  data-testid="ce-create-record"
                  disabled={busy || !question.trim() || !activity.trim()}
                  onClick={() =>
                    void run(async () => {
                      const created = await service!.createRecord({ question, learningActivity: activity });
                      setQuestion("");
                      setActivity("");
                      select(created.record.id);
                    })
                  }
                >
                  Create record
                </Button>
              </div>
            </section>
            <ProviderSection state={state} busy={busy} providerUrl={providerUrl} setProviderUrl={setProviderUrl} onAdd={(baseUrl) => void run(async () => void (await service!.addProvider({ baseUrl })))} />
          </>
        ) : null}

        {state && record && selected ? (
          <section className="flex flex-col gap-3 text-ui-sm" data-testid="ce-record" data-state={record.state} data-credit-status={selected.creditStatus}>
            <div>
              <Button size="xs" variant="ghost" data-testid="ce-back" onClick={() => select(null)}>
                ← All records
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-ui-md font-medium">{record.question}</h3>
              <Badge variant="secondary" data-testid="ce-state">
                {STATE_LABEL[record.state]}
              </Badge>
              {editable && !editingRecord ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  data-testid="ce-edit-record"
                  onClick={() => setEditingRecord({ question: record.question, learningActivity: record.learningActivity })}
                >
                  Edit
                </Button>
              ) : null}
            </div>
            {editable && editingRecord ? (
              <EditRecordForm
                draft={editingRecord}
                busy={busy}
                onChange={setEditingRecord}
                onCancel={() => setEditingRecord(null)}
                onSave={() =>
                  void run(async () => {
                    await service!.editRecord({
                      recordId: record.id,
                      question: editingRecord.question,
                      learningActivity: editingRecord.learningActivity,
                    });
                    setEditingRecord(null);
                    setReview(null);
                    setMessage("Record updated.");
                  })
                }
              />
            ) : (
              <p>{record.learningActivity}</p>
            )}
            {selected.textFlags.length ? (
              <p className="text-destructive" data-testid="ce-text-flags">
                The question or activity looks like it contains patient information ({selected.textFlags.join(", ")}). It cannot be sent until you edit it.
              </p>
            ) : null}
            {!editable ? <p className="text-muted-foreground">This record keeps the evidence that was sent. It can no longer be edited.</p> : null}

            <div className="flex flex-col gap-1">
              <h4 className="font-medium">Evidence</h4>
              <EvidenceList
                evidence={record.evidence}
                editable={editable}
                busy={busy}
                chosenForExport={chosenForExport}
                onToggleSend={(item, checked) =>
                  void run(async () => {
                    const { id, label, note, sourceRevision, containsPatientInformation } = item;
                    await service!.saveEvidence({ recordId: record.id, evidence: { id, label, ...(note ? { note } : {}), sourceRevision, approvedForSubmission: checked, containsPatientInformation } });
                    setReview(null);
                  })
                }
                onToggleExport={(id, checked) => setExportIds(checked ? [...new Set([...chosenForExport, id])] : chosenForExport.filter((entry) => entry !== id))}
              />
              {editable ? (
                <AddEvidenceForm
                  busy={busy}
                  onAdd={async (input) => {
                    let saved = false;
                    await run(async () => {
                      const result = await service!.saveEvidence({ recordId: record.id, evidence: input });
                      saved = true;
                      setExportIds(null);
                      setReview(null);
                      setMessage(result.flags.length ? `This evidence looks like it contains patient information (${result.flags.join(", ")}). It stays on this Mac and is never exported or sent.` : null);
                    });
                    return saved;
                  }}
                />
              ) : null}
              <div>
                <Button size="sm" variant="outline" data-testid="ce-export" disabled={busy || chosenForExport.length === 0} onClick={() => void run(exportRecord)}>
                  Export selected evidence…
                </Button>
              </div>
            </div>

            {editable ? (
              <div className="flex flex-col gap-2" data-testid="ce-submit">
                <h4 className="font-medium">Send to a provider</h4>
                {state.providers.length === 0 ? <p className="text-muted-foreground">Set up a provider on the records page first.</p> : null}
                <div className="flex flex-wrap gap-2">
                  {state.providers.map((provider) => (
                    <Button
                      key={provider.id}
                      size="sm"
                      variant="outline"
                      data-testid="ce-review-payload"
                      data-provider-id={provider.id}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const { payload } = await service!.previewSubmission({ recordId: record.id, providerId: provider.id });
                          setReview({ recordId: record.id, providerId: provider.id, payload });
                        })
                      }
                    >
                      Review the payload for {provider.name}
                    </Button>
                  ))}
                </div>
                {review && review.recordId === record.id ? (
                  <div className="flex flex-col gap-2">
                    <p>This is exactly what will be sent. Nothing else from this record leaves this Mac.</p>
                    <pre className="max-h-64 overflow-auto rounded bg-muted p-2 text-ui-xs" data-testid="ce-payload-preview">
                      {JSON.stringify(review.payload, null, 2)}
                    </pre>
                    <div>
                      <Button
                        size="sm"
                        data-testid="ce-send"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const sent = await service!.submit({ recordId: record.id, providerId: review.providerId, reviewedDigest: review.payload.digest });
                            setReview(null);
                            setMessage(sent.message);
                          })
                        }
                      >
                        Send this reviewed payload
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {record.state === "pending" ? (
              <div className="flex flex-col gap-2" data-testid="ce-pending">
                <p>
                  The submission is queued on this Mac and the provider has not acknowledged it. Orvlet does not retry on its own.
                  {open?.lastError ? <span data-testid="ce-pending-error"> Last attempt: {open.lastError}</span> : null}
                </p>
                <div className="flex gap-2">
                  <Button size="sm" data-testid="ce-retry" disabled={busy} onClick={() => void run(async () => setMessage((await service!.retryPending({ recordId: record.id })).message))}>
                    Retry sending
                  </Button>
                  <Button size="sm" variant="outline" data-testid="ce-cancel" disabled={busy} onClick={() => void run(async () => void (await service!.cancelPending({ recordId: record.id })))}>
                    Cancel queued submission
                  </Button>
                </div>
              </div>
            ) : null}
            {record.state === "submitted" || record.state === "confirmed" ? (
              <div>
                <Button size="sm" variant="outline" data-testid="ce-refresh" disabled={busy} onClick={() => void run(async () => setMessage((await service!.refreshStatus({ recordId: record.id })).message))}>
                  Check with the provider
                </Button>
              </div>
            ) : null}

            {record.credit ? (
              <div className="flex flex-col gap-1 rounded-md border border-border p-2" data-testid="ce-credit" data-credit-status={selected.creditStatus}>
                <div className="flex items-center gap-2">
                  <span className="font-medium">
                    {record.credit.amount} {record.credit.unit}
                  </span>
                  <Badge variant={selected.creditStatus === "active" ? "secondary" : "destructive"} data-testid="ce-credit-status">
                    {CREDIT_LABEL[selected.creditStatus]}
                  </Badge>
                  {selected.testOnlyProvider ? <Badge variant="outline">Test credit (not accredited)</Badge> : null}
                </div>
                <span className="text-muted-foreground">
                  Receipt {record.credit.receiptId} from {selected.providerName ?? record.credit.providerId}
                  {record.credit.expiresAt ? `, expires ${record.credit.expiresAt.slice(0, 10)}` : ""}
                  {record.credit.revokedAt ? `, revoked ${record.credit.revokedAt.slice(0, 10)}` : ""}
                </span>
              </div>
            ) : null}

            {record.submissions.length ? (
              <div className="flex flex-col gap-1">
                <h4 className="font-medium">Submissions</h4>
                <ul className="flex flex-col gap-1" data-testid="ce-submissions">
                  {record.submissions.map((entry) => (
                    <li key={`${entry.dedupeKey}-${entry.submittedAt}`} data-testid="ce-submission" data-status={entry.status}>
                      {entry.submittedAt.slice(0, 16).replace("T", " ")}: {entry.status}
                      {entry.rejectionReason ? ` (${entry.rejectionReason})` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <h4 className="font-medium">History</h4>
              <ol className="flex flex-col gap-1 text-muted-foreground" data-testid="ce-history">
                {record.history.map((entry, index) => (
                  <li key={index} data-to={entry.to}>
                    {entry.at.slice(0, 16).replace("T", " ")}: {entry.reason}
                  </li>
                ))}
              </ol>
            </div>
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
