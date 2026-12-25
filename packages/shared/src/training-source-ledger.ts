/** Training-data source ledger (row 2737): ship, research-only and held lanes; export refusal. */
export type SourceLane = "ship" | "research-only" | "held";
export interface TrainingSource { id: string; license: string; lane: SourceLane; provenance: string }
export interface ModelLabel { label: "shippable" | "research-only"; blockers: string[] }

export function validateSource(s: TrainingSource): string | null {
  if (!s.id || !s.license.trim() || !s.provenance.trim()) return `Source ${s.id || "(unnamed)"} needs an id, a licence and provenance.`;
  return null;
}
export function labelModel(sources: readonly TrainingSource[]): ModelLabel {
  const blockers = sources.filter((s) => s.lane !== "ship" || validateSource(s)).map((s) => s.id);
  return blockers.length === 0 ? { label: "shippable", blockers } : { label: "research-only", blockers };
}
export function checkExportAsShippable(sources: readonly TrainingSource[]): { allowed: boolean; reason: string } {
  const l = labelModel(sources);
  return l.label === "shippable" ? { allowed: true, reason: "All sources are in the ship lane." }
    : { allowed: false, reason: `Export as a shippable artifact refused; replace these sources first: ${l.blockers.join(", ")}.` };
}
