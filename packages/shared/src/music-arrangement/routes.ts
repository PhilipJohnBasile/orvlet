import { ARRANGEMENT_LIMITS } from "./validate.js";
import { durationSeconds } from "./timing.js";
import type { Arrangement, RenderRefusal, RouteIdentity, RouteQualification, UnsupportedOutput } from "./types.js";

export const NOTATION_SYNTH_ROUTE: RouteQualification = {
  route: { kind: "notation-synth", modelId: "orvlet/notation-synth-v1" },
  maxDurationSeconds: 600,
  input: "instrumental",
  returnsStems: true,
  returnsVocals: false,
};

export type RouteDecision =
  | { ok: true; qualification: RouteQualification; unsupportedOutputs: UnsupportedOutput[] }
  | { ok: false; refusal: RenderRefusal };

const sameRoute = (a: RouteIdentity, b: RouteIdentity) => a.kind === b.kind && a.modelId === b.modelId && (a.revision ?? "") === (b.revision ?? "");

/**
 * Admits a render request. A route is usable only when it is the built-in notation synthesiser or has an
 * explicit qualification record; nothing falls back to another route and nothing is dispatched here.
 */
export function admitRender(a: Arrangement, route: RouteIdentity, qualifications: readonly RouteQualification[] = []): RouteDecision {
  const q = sameRoute(route, NOTATION_SYNTH_ROUTE.route)
    ? NOTATION_SYNTH_ROUTE
    : qualifications.find((c) => sameRoute(c.route, route));
  if (!q) {
    return { ok: false, refusal: { code: "route-not-qualified", message: `Route ${route.kind}:${route.modelId} has no qualification record (model id, revision, duration limit, lyric input, stems). No other route was tried.` } };
  }
  const seconds = durationSeconds(a);
  if (seconds > q.maxDurationSeconds) {
    return { ok: false, refusal: { code: "duration-exceeds-route-limit", message: `Song is ${seconds.toFixed(1)} s; ${q.route.modelId} accepts at most ${q.maxDurationSeconds} s.`, limitSeconds: q.maxDurationSeconds, durationSeconds: seconds } };
  }
  if (q.route.kind === "notation-synth") {
    if (a.tracks.length > ARRANGEMENT_LIMITS.maxTracks) return { ok: false, refusal: { code: "route-limit", message: "Too many tracks for the notation synthesiser." } };
  }
  const hasLyrics = a.lyrics.some((l) => l.text.trim().length > 0);
  if (hasLyrics && q.input === "instrumental" && q.route.kind !== "notation-synth") {
    return { ok: false, refusal: { code: "lyrics-not-accepted", message: `${q.route.modelId} is instrumental-only; remove the lyrics or pick a vocal route.` } };
  }
  if (!hasLyrics && q.input === "lyrics") {
    return { ok: false, refusal: { code: "lyrics-required", message: `${q.route.modelId} needs lyrics as input.` } };
  }
  const unsupported: UnsupportedOutput[] = [];
  if (!q.returnsStems) unsupported.push({ output: "stems", reason: `${q.route.modelId} returns one mixed audio file.` });
  if (hasLyrics && !q.returnsVocals) unsupported.push({ output: "sung-vocals", reason: "Lyrics are kept as editable text and MIDI lyric events; this route does not perform them as vocals." });
  return { ok: true, qualification: q, unsupportedOutputs: unsupported };
}
