import type { ProfilerOnRenderCallback } from "react";

/** Profiler regions, outermost first; self time = actual duration minus these direct children. */
export const NESTING: Readonly<Record<string, readonly string[]>> = {
  ConversationTimeline: ["TurnRow"],
  TurnRow: ["MessageResponse"],
  MessageResponse: [],
};
export const REGIONS = Object.keys(NESTING);

export interface RegionTotals { renders: number; mounts: number; actualMs: number }

export class ProfileCollector {
  readonly totals = new Map<string, RegionTotals>(REGIONS.map((id) => [id, { renders: 0, mounts: 0, actualMs: 0 }]));
  readonly onRender: ProfilerOnRenderCallback = (id, phase, actualDuration) => {
    const t = this.totals.get(id);
    if (!t) return;
    t.renders += 1;
    if (phase === "mount") t.mounts += 1;
    t.actualMs += actualDuration;
  };

  /** Per region: renders, actual ms and derived self ms. */
  result(): Record<string, { renders: number; actualMs: number; selfMs: number }> {
    const out: Record<string, { renders: number; actualMs: number; selfMs: number }> = {};
    for (const id of REGIONS) {
      const t = this.totals.get(id)!;
      const nested = NESTING[id]!.reduce((sum, child) => sum + this.totals.get(child)!.actualMs, 0);
      out[id] = { renders: t.renders, actualMs: t.actualMs, selfMs: Math.max(0, t.actualMs - nested) };
    }
    return out;
  }
}
