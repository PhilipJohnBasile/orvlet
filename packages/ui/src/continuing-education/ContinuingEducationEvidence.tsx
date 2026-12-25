// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Evidence of one continuing-education record (specs/continuing-education-records.md, "Records and
// evidence"): which items go to the provider, which go into an export, and adding an item. Patient
// information is shown as such and can be neither sent nor exported.
import { useState } from "react";
import type { ContinuingEducationEvidence } from "@orvlet/shared/continuing-education-records";
import type { ContinuingEducationEvidenceInput, ContinuingEducationStateView } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

export function EvidenceList({
  evidence,
  editable,
  busy,
  chosenForExport,
  onToggleSend,
  onToggleExport,
}: {
  evidence: ContinuingEducationEvidence[];
  editable: boolean;
  busy: boolean;
  chosenForExport: string[];
  onToggleSend: (item: ContinuingEducationEvidence, checked: boolean) => void;
  onToggleExport: (id: string, checked: boolean) => void;
}) {
  return (
    <ul className="flex flex-col gap-1" data-testid="ce-evidence-list">
      {evidence.map((item) => (
        <li
          key={item.id}
          className="flex flex-col gap-1 rounded-md border border-border p-2"
          data-testid="ce-evidence"
          data-evidence-id={item.id}
          data-label={item.label}
          data-patient={item.containsPatientInformation ? "yes" : "no"}
          data-selected={item.approvedForSubmission ? "yes" : "no"}
        >
          <div className="flex items-center gap-2">
            <span className="font-medium">{item.label}</span>
            <span className="text-muted-foreground">from {item.sourceRevision}</span>
            {item.containsPatientInformation ? <Badge variant="destructive">Patient information: never exported or sent</Badge> : null}
          </div>
          {item.note ? <p className="whitespace-pre-wrap text-muted-foreground">{item.containsPatientInformation ? "(hidden: contains patient information)" : item.note}</p> : null}
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2">
              <Checkbox
                aria-label={`Send ${item.label} to the provider`}
                data-testid="ce-evidence-send"
                checked={item.approvedForSubmission}
                disabled={busy || !editable || item.containsPatientInformation}
                onCheckedChange={(checked) => onToggleSend(item, checked === true)}
              />
              Send to provider
            </label>
            <label className="flex items-center gap-2">
              <Checkbox
                aria-label={`Export ${item.label}`}
                data-testid="ce-evidence-export"
                checked={!item.containsPatientInformation && chosenForExport.includes(item.id)}
                disabled={item.containsPatientInformation}
                onCheckedChange={(checked) => onToggleExport(item.id, checked === true)}
              />
              Include in export
            </label>
          </div>
        </li>
      ))}
    </ul>
  );
}

const EMPTY = { label: "", sourceRevision: "", note: "", patient: false, selected: true };

/** Adds one evidence item; `onAdd` resolves true when the Host saved it. */
export function AddEvidenceForm({ busy, onAdd }: { busy: boolean; onAdd: (evidence: ContinuingEducationEvidenceInput) => Promise<boolean> }) {
  const [draft, setDraft] = useState(EMPTY);
  return (
    <div className="flex flex-col gap-2 rounded-md border border-dashed border-border p-2" data-testid="ce-add-evidence">
      <label className="flex flex-col gap-1">
        Evidence label
        <Input data-testid="ce-evidence-label" value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        Source revision (where it came from)
        <Input data-testid="ce-evidence-source" value={draft.sourceRevision} onChange={(event) => setDraft({ ...draft, sourceRevision: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        Evidence text (optional)
        <Textarea data-testid="ce-evidence-note" value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} />
      </label>
      <label className="flex items-center gap-2">
        <Checkbox data-testid="ce-evidence-patient" checked={draft.patient} onCheckedChange={(checked) => setDraft({ ...draft, patient: checked === true })} />
        Contains patient information (kept on this Mac only)
      </label>
      <label className="flex items-center gap-2">
        <Checkbox data-testid="ce-evidence-selected" checked={draft.selected} onCheckedChange={(checked) => setDraft({ ...draft, selected: checked === true })} />
        Select for submission
      </label>
      <div>
        <Button
          size="sm"
          data-testid="ce-evidence-add"
          disabled={busy || !draft.label.trim() || !draft.sourceRevision.trim()}
          onClick={() =>
            void onAdd({
              label: draft.label,
              ...(draft.note.trim() ? { note: draft.note } : {}),
              sourceRevision: draft.sourceRevision,
              approvedForSubmission: draft.selected,
              containsPatientInformation: draft.patient,
            }).then((saved) => {
              if (saved) setDraft(EMPTY);
            })
          }
        >
          Add evidence
        </Button>
      </div>
    </div>
  );
}

export function EditRecordForm({
  draft,
  busy,
  onChange,
  onSave,
  onCancel,
}: {
  draft: { question: string; learningActivity: string };
  busy: boolean;
  onChange: (next: { question: string; learningActivity: string }) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2" data-testid="ce-edit-form">
      <label className="flex flex-col gap-1">
        Question or learning need
        <Textarea data-testid="ce-edit-question" value={draft.question} onChange={(event) => onChange({ ...draft, question: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        Learning activity
        <Textarea data-testid="ce-edit-activity" value={draft.learningActivity} onChange={(event) => onChange({ ...draft, learningActivity: event.target.value })} />
      </label>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || !draft.question.trim() || !draft.learningActivity.trim()} data-testid="ce-edit-save" onClick={onSave}>
          Save changes
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} data-testid="ce-edit-cancel" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function ProviderSection({
  state,
  busy,
  providerUrl,
  setProviderUrl,
  onAdd,
}: {
  state: ContinuingEducationStateView;
  busy: boolean;
  providerUrl: string;
  setProviderUrl: (value: string) => void;
  onAdd: (baseUrl: string) => void;
}) {
  return (
    <section className="flex flex-col gap-2 text-ui-sm" data-testid="ce-providers">
      <h3 className="text-ui-md font-medium">Providers</h3>
      <p className="text-muted-foreground">
        Orvlet ships no accredited provider. The only provider type available is a local test provider that runs on this Mac; its credits are not real.
      </p>
      <ul className="flex flex-col gap-1">
        {state.providers.map((provider) => (
          <li key={provider.id} className="flex flex-wrap items-center gap-2" data-testid="ce-provider" data-provider-id={provider.id} data-accredited="no">
            <span className="font-medium">{provider.name}</span>
            <Badge variant="outline">{provider.adapterLabel}</Badge>
            <span className="text-muted-foreground">
              {provider.baseUrl}, key {provider.keyFingerprint}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex items-end gap-2">
        <label className="flex flex-1 flex-col gap-1">
          Local test provider address
          <Input data-testid="ce-provider-url" value={providerUrl} onChange={(event) => setProviderUrl(event.target.value)} />
        </label>
        <Button size="sm" variant="outline" data-testid="ce-provider-add" disabled={busy || !providerUrl.trim()} onClick={() => onAdd(providerUrl.trim())}>
          Add local test provider
        </Button>
      </div>
    </section>
  );
}
