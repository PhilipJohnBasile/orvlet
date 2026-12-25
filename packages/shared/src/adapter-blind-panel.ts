/** Three-arm blind panel gate (row 2734): an adapter ships only if it beats the prompted base with zero fabrication. */
export type PanelArm = "base" | "prompted_base" | "adapter";
export interface PanelJudgement { promptId: string; ranks: Record<PanelArm, number>; fabrications: Record<PanelArm, number> }
export interface PanelResult { averageRank: Record<PanelArm, number>; adapterFabrications: number; prompts: number; canShip: boolean; reason: string; }

export function evaluateThreeArmPanel(judgements: readonly PanelJudgement[]): PanelResult {
  const arms: PanelArm[] = ["base", "prompted_base", "adapter"];
  const avg = { base: 0, prompted_base: 0, adapter: 0 } as Record<PanelArm, number>;
  let fab = 0;
  for (const j of judgements) {
    for (const a of arms) avg[a] += j.ranks[a] / judgements.length;
    fab += j.fabrications.adapter;
  }
  if (judgements.length === 0) return { averageRank: avg, adapterFabrications: 0, prompts: 0, canShip: false, reason: "No held-out judgements; the adapter cannot ship." };
  const beats = avg.adapter < avg.prompted_base; // lower rank is better
  const canShip = beats && fab === 0;
  const reason = canShip ? "Adapter beats the prompted base with zero fabrication."
    : !beats ? `Adapter rank ${avg.adapter.toFixed(2)} does not beat prompted base ${avg.prompted_base.toFixed(2)}.`
    : `Adapter fabricated ${fab} time(s); zero is required.`;
  return { averageRank: avg, adapterFabrications: fab, prompts: judgements.length, canShip, reason };
}
