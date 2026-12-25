import type {
  TimelineInk,
  WorkflowTimelineModel,
} from "@/components/workflow-timeline/timeline-model.js";

/**
 * Remote line layout: translate the timeline model into **segments**
 * to draw the curves and track. A pure function, with only subtitle and pixel offsets, no React, no DOM — rendering by painting.
 *
 * The main track t row is `x = 21 + 12t`; the branch track in the band departs from the top of the band 13px,
 * crosses over the curve, leaves the main track, goes down to the top of the junction station (or the bottom of the junction if there is no station), then mirrors the curve back to the main track.
 * As usual, the crossing line is the one that intersects the main line — control flow actually goes through there, but this segment is not highlighted on the main line.
 *
 * The entire track **is directed** and checked (`from → to`), not by `from` index: a station in the band can be both the left end of the double line and the left end of the main line at the same time
 * so `from` is no longer unique.
 */

/** Separation / curve height. */
const SPINE_CURVE_PX = 13;

/** A row segment. `from` / `to` are the default coverage (px, distance to the top; used only to give the curve a place). */
export interface SpineRailPiece {
  track: number;
  ink: TimelineInk;
  /** `above` = top half, `below` = bottom half, `full` = the whole segment is traversed. */
  position: "above" | "below" | "full";
  from?: number;
  to?: number;
}

/** Branch line leaving / returning to the main track: 13px. */
export interface SpineCurvePiece {
  kind: "fork" | "merge";
  track: number;
  ink: TimelineInk;
  /** The top or bottom of the bar (no merging stations when the flow is painted at the bottom of a band end section). */
  at: "top" | "bottom";
}

export interface SpineSection {
  rails: SpineRailPiece[];
  curves: SpineCurvePiece[];
}

export function spineSections(model: WorkflowTimelineModel): SpineSection[] {
  const sections: SpineSection[] = model.stations.map(() => ({ curves: [], rails: [] }));
  const trackAt = (i: number): number => model.stations[i]?.track ?? 0;
  const plain = model.rails.filter((rail) => rail.kind === undefined);
  /** Passing through it: both sides lie on the track line (the main line passes through the branch station; the branch line passes the other station). */
  const spanning = (i: number, track: number): TimelineInk | undefined =>
    plain.find(
      (rail) =>
        rail.from < i && i < rail.to && trackAt(rail.from) === track && trackAt(rail.to) === track,
    )?.ink;
  const pairInk = (from: number, to: number): TimelineInk =>
    plain.find((rail) => rail.from === from && rail.to === to)?.ink ?? "faint";

  model.stations.forEach((station, i) => {
    const section = sections[i]!;
    const band =
      station.track === 0 ? undefined : model.bands.find((b) => b.from <= i && i <= b.to);
    const track = band?.tracks[station.track];
    if (track === undefined) {
      // Stations on the main line: as before, earlier stations paint the bottom half, later stations paint the top half; neighboring stations without boundaries remain empty.
      const above = model.rails.find(
        (rail) => rail.to === i && rail.kind !== "twin" && rail.kind !== "merge",
      );
      const below = model.rails.find(
        (rail) => rail.from === i && rail.kind !== "twin" && rail.kind !== "fork",
      );
      if (above !== undefined) section.rails.push({ ink: above.ink, position: "above", track: 0 });
      if (below !== undefined) section.rails.push({ ink: below.ink, position: "below", track: 0 });
      return;
    }
    // Branch stations: at most the bottom two cut their own track; the first two endpoints read the track entrance output (i.e. the dive / curve flow).
    const at = track.stations.indexOf(i);
    const previous = track.stations[at - 1];
    const next = track.stations[at + 1];
    section.rails.push({
      ink: previous === undefined ? track.entry : pairInk(previous, i),
      position: "above",
      track: station.track,
    });
    section.rails.push({
      ink: next === undefined ? track.exit : pairInk(i, next),
      position: "below",
      track: station.track,
    });
    const main = spanning(i, 0);
    if (main !== undefined) section.rails.push({ ink: main, position: "full", track: 0 });
  });

  for (const band of model.bands) {
    band.tracks.forEach((track, t) => {
      if (t === 0) return;
      const end = band.join ?? band.to;
      const first = track.stations[0]!;
      const last = track.stations[track.stations.length - 1]!;
      // Without a merging station, the flow is painted at the bottom of the end section; that section's curve is shorter by 13px.
      const tail = band.join === undefined ? SPINE_CURVE_PX : undefined;
      sections[band.from]?.curves.push({ at: "top", ink: track.entry, kind: "fork", track: t });
      sections[end]?.curves.push({
        at: tail === undefined ? "top" : "bottom",
        ink: track.exit,
        kind: "merge",
        track: t,
      });
      for (let i = band.from; i <= end; i += 1) {
        const section = sections[i];
        if (section === undefined) continue;
        if (track.stations.includes(i)) {
          if (tail !== undefined && i === end) {
            for (const rail of section.rails) {
              if (rail.track === t && rail.position === "below") rail.to = tail;
            }
          }
          continue;
        }
        // When there is a merging station, the top of the merging section is a curve rather than a straight pass-through.
        if (i === end && tail === undefined) continue;
        const ink =
          i < first ? track.entry : i > last ? track.exit : (spanning(i, t) ?? track.exit);
        section.rails.push({
          ink,
          position: "full",
          track: t,
          ...(i === band.from ? { from: SPINE_CURVE_PX } : {}),
          ...(tail !== undefined && i === end ? { to: tail } : {}),
        });
      }
    });
  }
  return sections;
}
