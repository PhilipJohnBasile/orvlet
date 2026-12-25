// The two-track caption display (specs/timed-translated-captions.md, "In the app", row 1492). Pure:
// one row per source caption with its translation (target language and measured latency) or the
// issue that kept it out, a state banner, the language ranges and the latency summary.
import type { CaptionsDetail } from "@orvlet/shared/audio-studio";

export interface CaptionDisplayRow {
  id: string;
  index: number;
  startMs: number;
  endMs: number;
  source: string;
  translated: { text: string; language: string; latencyMs: number | null } | null;
  issue: { code: string; message: string } | null;
  /** Set on the first row of a language range (a mid-stream change is shown where it starts). */
  rangeLanguage: string | null;
}

export interface CaptionDisplay {
  rows: CaptionDisplayRow[];
  state: CaptionsDetail["state"];
  banner: string;
  latency: { count: number; medianMs: number; worstMs: number } | null;
  ranges: string;
  drift: string;
}

const STATE_TEXT: Record<CaptionsDetail["state"], string> = {
  ready: "Every caption is translated.",
  partial: "Some captions are not translated; each one says why.",
  "unsupported-language": "The translation route does not support the target language, so nothing was translated.",
};

/** Caption time as m:ss.mmm. */
export function formatCaptionTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor((total % 60_000) / 1_000);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(total % 1_000).padStart(3, "0")}`;
}

export function buildCaptionDisplay(detail: CaptionsDetail): CaptionDisplay {
  const translatedBySource = new Map(detail.translatedTrack.map((segment) => [segment.sourceSegmentId, segment]));
  const issueBySource = new Map<string, { code: string; message: string }>();
  for (const issue of detail.issues) if (!issueBySource.has(issue.segmentId)) issueBySource.set(issue.segmentId, { code: issue.code, message: issue.message });
  const rangeStarts = new Map<string, string>();
  for (const range of detail.languageRanges) rangeStarts.set(range.fromSegmentId ?? detail.sourceTrack[0]?.id ?? "", range.targetLanguage);
  const rows = detail.sourceTrack.map((segment, index): CaptionDisplayRow => {
    const translated = translatedBySource.get(segment.id);
    return {
      id: segment.id,
      index: index + 1,
      startMs: segment.startMs,
      endMs: segment.endMs,
      source: segment.text,
      translated: translated
        ? { text: translated.text, language: translated.targetLanguage, latencyMs: typeof translated.latencyMs === "number" ? translated.latencyMs : null }
        : null,
      issue: translated ? null : (issueBySource.get(segment.id) ?? { code: "missing_translation", message: "No translation." }),
      rangeLanguage: rangeStarts.get(segment.id) ?? null,
    };
  });
  const latencies = detail.translatedTrack
    .map((segment) => segment.latencyMs)
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b);
  const median =
    latencies.length === 0
      ? 0
      : latencies.length % 2 === 1
        ? latencies[(latencies.length - 1) / 2]!
        : Math.round((latencies[latencies.length / 2 - 1]! + latencies[latencies.length / 2]!) / 2);
  const ranges = detail.languageRanges
    .map((range) => {
      const row = range.fromSegmentId ? rows.find((candidate) => candidate.id === range.fromSegmentId) : rows[0];
      return `${range.targetLanguage} from caption ${row?.index ?? 1}`;
    })
    .join(", then ");
  const drift = detail.drift.allWithinZero
    ? "Export and reload: 0 ms drift on both tracks."
    : `Export and reload drift: source ${detail.drift.sourceWorstMs ?? "?"} ms, translated ${detail.drift.translatedWorstMs ?? "?"} ms.`;
  return {
    rows,
    state: detail.state,
    banner: STATE_TEXT[detail.state],
    latency: latencies.length > 0 ? { count: latencies.length, medianMs: median, worstMs: latencies.at(-1)! } : null,
    ranges,
    drift,
  };
}
