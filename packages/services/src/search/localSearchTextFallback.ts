// Zero-VRAM local search fallback helpers for document text and transcript segments
// (specs/natural-language-fallback.md). Used only when no CLIP/MLX/GGUF meaning model is chosen.
import { findMediaMoments, type MediaSegment } from "@orvlet/shared/local-media-moments";
import { LOCAL_SEARCH_MAX_MOMENTS, type LocalSearchKind, type LocalSearchResult } from "@orvlet/shared/local-file-search";
import { nativeCosine } from "../knowledge/nativeCosine.js";
import type { LocalSearchTextMeaningPort } from "../local-search/localSearchIndexTypes.js";

export const LOCAL_SEARCH_TEXT_FALLBACK_THRESHOLD = 0.35;

export interface TextFallbackEntry {
  path: string;
  kind: LocalSearchKind;
  text?: string;
  textVector?: number[];
  textIdentity?: string;
  segments?: MediaSegment[];
  segmentIdentity?: string;
}

export async function indexEntryWithTextFallback(
  entry: TextFallbackEntry,
  port: LocalSearchTextMeaningPort,
  signal: AbortSignal,
): Promise<void> {
  if (!(await port.available())) return;
  if (entry.kind === "document" && entry.text) {
    const sample = (port.prepareDocumentText ? port.prepareDocumentText(entry.text) : entry.text).trim();
    if (sample && (!entry.textVector || !entry.textIdentity)) {
      const embedded = await port.embed([sample], signal);
      const vector = embedded?.vectors[0];
      if (embedded && vector) {
        entry.textVector = vector;
        entry.textIdentity = embedded.model;
      }
    }
  }
  if ((entry.kind === "video" || entry.kind === "audio") && entry.segments?.length && entry.segmentIdentity === undefined) {
    const texts = entry.segments.map((segment) => segment.text.slice(0, 300));
    const embedded = await port.embed(texts, signal);
    if (embedded && embedded.vectors.length === entry.segments.length) {
      entry.segments = entry.segments.map((segment, index) => {
        const v = embedded.vectors[index];
        return v ? { ...segment, v } : segment;
      });
      entry.segmentIdentity = embedded.model;
    }
  }
}

export async function searchEntriesWithTextFallback(input: {
  entries: readonly TextFallbackEntry[];
  inside: (path: string) => boolean;
  query: string;
  owner: object;
  port: LocalSearchTextMeaningPort;
  add: (entry: TextFallbackEntry, patch: Partial<LocalSearchResult> & { matchedBy: LocalSearchResult["matchedBy"] }) => void;
  existingMoments: (path: string) => NonNullable<LocalSearchResult["moments"]>;
}): Promise<{ meaningUsed: boolean; meaningReason?: string }> {
  if (!(await input.port.available())) {
    return { meaningUsed: false };
  }
  const hasIndexedText = input.entries.some(
    (entry) => input.inside(entry.path) && (Boolean(entry.textVector && entry.textIdentity) || Boolean(entry.segments?.length && entry.segmentIdentity)),
  );
  if (!hasIndexedText) {
    return { meaningUsed: false };
  }
  const queryEmbedded = await input.port.embed([input.query]);
  const queryVector = queryEmbedded?.vectors[0];
  if (!queryEmbedded || !queryVector) {
    return { meaningUsed: false };
  }
  const model = queryEmbedded.model;
  const scores = await nativeCosine().scores({
    owner: input.owner,
    refs: input.entries.map((entry) =>
      entry.textVector && entry.textIdentity === model && input.inside(entry.path) ? entry.textVector : undefined,
    ),
    resolve: (ref) => ref as number[] | undefined,
    query: queryVector,
  });
  for (const [position, entry] of input.entries.entries()) {
    if (!input.inside(entry.path)) continue;
    if (entry.textVector && entry.textIdentity === model) {
      const score = scores[position]!;
      if (score >= LOCAL_SEARCH_TEXT_FALLBACK_THRESHOLD) {
        input.add(entry, { matchedBy: ["meaning"], score });
      }
    } else if (entry.segments?.length && entry.segmentIdentity === model) {
      const moments = findMediaMoments({
        query: input.query,
        queryVector,
        segments: entry.segments,
      }).filter((moment) => moment.matchedBy.includes("meaning"));
      if (moments.length > 0) {
        const merged = [...input.existingMoments(entry.path)];
        for (const moment of moments) {
          const seen = merged.find((other) => other.source === moment.source && other.timeSeconds === moment.timeSeconds);
          if (seen) seen.matchedBy = [...new Set([...seen.matchedBy, ...moment.matchedBy])];
          else merged.push(moment);
        }
        input.add(entry, {
          matchedBy: ["meaning"],
          score: moments[0]!.score ?? 0,
          moments: merged.slice(0, LOCAL_SEARCH_MAX_MOMENTS),
          ...(input.existingMoments(entry.path).length === 0 ? { frameTimeSeconds: moments[0]!.timeSeconds } : {}),
        });
      }
    }
  }
  return {
    meaningUsed: true,
    meaningReason: "Using Apple NaturalLanguage (zero VRAM) for document and transcript meaning; choose a CLIP model for images and video frames.",
  };
}
