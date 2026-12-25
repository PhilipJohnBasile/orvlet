import type { CapturedIssueEvidence } from "./productIssueEvidence.js";

export function IssueEvidenceCard({ capture, selected, disabled, onSelection }: {
  capture: CapturedIssueEvidence; selected: readonly number[]; disabled: boolean;
  onSelection: (indices: number[]) => void;
}) {
  const p = capture.preview;
  return <section aria-label="Captured issue evidence" className="rounded border bg-card p-3 flex flex-col gap-2 text-ui-sm">
    <h3 className="text-ui-base">{p.title}</h3>
    <p className="break-all">Status: {p.state}<br />Source / tenant: {p.repository.host}<br />Project: {p.repository.path}<br />
      Stable identity: {p.url} (#{p.number})<br />Queried at: {capture.queriedAt}<br />Source updated at: {p.updatedAt}<br />Revision: {p.digest}</p>
    <p className="text-foreground-subtle">Captured untrusted data. Select evidence to investigate; displaying this card does not authorize any action.</p>
    {capture.excerpts.map((excerpt, index) => <label key={index} className="flex gap-2 items-start">
      <input type="checkbox" aria-label={`Select evidence ${index + 1}`} checked={selected.includes(index)} disabled={disabled}
        onChange={(event) => onSelection(event.target.checked ? [...selected, index].sort((a, b) => a - b) : selected.filter((value) => value !== index))} />
      <span className="whitespace-pre-wrap break-all">{excerpt}</span>
    </label>)}
  </section>;
}
