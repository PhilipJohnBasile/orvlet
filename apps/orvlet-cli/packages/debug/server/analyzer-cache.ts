import type { CacheReport, CacheSegment, ContextSnapshotView, DeveloperRequest } from "../src/shared.js";
import { isRecord, numberValue, stringValue } from "./sources.js";
import type { DbObservation, EventRecord, LoadedObservation } from "./types.js";
import { extractUsage, modelName, arrayValue, preview, estimateTokens, compareIsoAsc } from "./analyzer-values.js";

export function buildCacheReports(
  traceId: string,
  sessions: Set<string>,
  observation: LoadedObservation,
): CacheReport[] {
  const reports: CacheReport[] = [];
  const traceEvents = observation.events.records
    .filter((event) => event.traceId === traceId)
    .sort((left, right) => compareIsoAsc(left.timestamp, right.timestamp));
  const modelRequests = traceEvents.filter((event) => event.type === "model_request");

  for (const request of modelRequests) {
    const complete = findNextEvent(traceEvents, request, "model_complete");
    const turnComplete = findNextEvent(traceEvents, request, "turn_complete");
    const usage = extractUsage(complete?.payload);
    const cacheStats = isRecord(turnComplete?.payload?.cacheStats)
      ? turnComplete?.payload?.cacheStats
      : undefined;
    const messages = arrayValue(request.payload?.messages).filter(isRecord);
    reports.push({
      id: `cache:${request.id}`,
      at: complete?.timestamp ?? request.timestamp,
      traceId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      model: modelName(request.payload),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      hitRate: usage.inputTokens > 0 ? usage.cacheReadTokens / usage.inputTokens : null,
      segments: cacheSegmentsFromMessages(messages, cacheStats, usage.cacheReadTokens),
      limitations: cacheLimitations(messages, cacheStats, usage.cacheReadTokens),
    });
  }

  if (reports.length === 0) {
    reports.push(...cacheReportsFromDb(traceId, sessions, observation.db.records[0]));
  }

  return reports;
}

export function findNextEvent(
  events: EventRecord[],
  current: EventRecord,
  type: string,
): EventRecord | undefined {
  const currentAt = current.timestamp ?? "";
  return events.find((event) => {
    if (event.type !== type) return false;
    if (current.turnId && event.turnId !== current.turnId) return false;
    return !currentAt || !event.timestamp || event.timestamp >= currentAt;
  });
}

export function cacheSegmentsFromMessages(
  messages: Record<string, unknown>[],
  cacheStats: Record<string, unknown> | undefined,
  cacheReadTokens: number,
): CacheSegment[] {
  const cachedMessages = numberValue(cacheStats?.cachedMessages);
  const lastCacheHit = cacheStats?.lastCacheHit === true;

  return messages.map((message, index) => {
    const content = String(message.content ?? "");
    const hasPrefixStats = lastCacheHit && cachedMessages !== undefined;
    const status = hasPrefixStats ? (index < cachedMessages ? "hit" : "miss") : "unknown";
    return {
      id: `message-${index}`,
      status,
      role: stringValue(message.role),
      source: "message",
      tokens: estimateTokens(content),
      chars: content.length,
      preview: preview(content),
      reason: hasPrefixStats
        ? "based on runtime of cachedMessages The statistics predict."
        : cacheReadTokens > 0
          ? "Provider Return to Cache token, But there is no text reference."
          : "This message does not cache any related information.",
    };
  });
}

export function cacheLimitations(
  messages: Record<string, unknown>[],
  cacheStats: Record<string, unknown> | undefined,
  cacheReadTokens: number,
): string[] {
  const limitations: string[] = [];
  if (messages.length === 0) {
    limitations.push("There is no current source of observation provider visible messages. ");
  }
  if (!cacheStats) {
    limitations.push("Lack of turn_complete.cacheStats, It is not possible to judge the status of the text.");
  }
  if (cacheReadTokens > 0) {
    limitations.push("Provider The cache token There is no specific life in the Chinese book.");
  }
  return limitations;
}

export function cacheReportsFromDb(
  traceId: string,
  sessions: Set<string>,
  db?: DbObservation,
): CacheReport[] {
  if (!db || sessions.size === 0) return [];
  const reports: CacheReport[] = [];

  for (const part of db.parts) {
    if (!sessions.has(part.sessionId) || part.type !== "step-finish") continue;
    const tokens = isRecord(part.data.tokens) ? part.data.tokens : undefined;
    if (!tokens) continue;
    const cache = isRecord(tokens?.cache) ? tokens.cache : undefined;
    const read = numberValue(cache?.read) ?? 0;
    const write = numberValue(cache?.write) ?? 0;
    const inputTokens = numberValue(tokens?.input) ?? 0;
    reports.push({
      id: `sqlite-cache:${part.id}`,
      at: part.createdAt,
      traceId,
      sessionId: part.sessionId,
      inputTokens,
      outputTokens: numberValue(tokens?.output) ?? 0,
      totalTokens: numberValue(tokens?.total) ?? 0,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      hitRate: inputTokens > 0 ? read / inputTokens : null,
      segments: [],
      limitations:
        read > 0 || write > 0
          ? ["SQLite There is a cache token, But no text cache report. "]
          : ["SQLite there is token usage, not observed cache read/write. "],
    });
  }

  return reports;
}

export function buildDeveloperRequests(
  observation: LoadedObservation,
  snapshots: ContextSnapshotView[],
  reports: CacheReport[],
): DeveloperRequest[] {
  const requests: DeveloperRequest[] = [];
  const hasFullSnapshot = snapshots.some((snapshot) => snapshot.observationLevel === "full");
  const hasExactCache = reports.some((report) =>
    report.segments.some(
      (segment) =>
        Boolean(segment.contentHash) && (segment.status === "hit" || segment.status === "miss"),
    ),
  );

  if (!hasFullSnapshot) {
    requests.push({
      title: "in model request Preproduction context_snapshot",
      eventName: "context_snapshot",
      reason: "Current data sources can only see the sub-text data, or can’t see it completely system prompt The text.",
      schema: [
        "traceId/sessionId/turnId/modelRequestId",
        "sections[].name/source/chars/tokens/contentHash/preview/artifactRef",
        "messages[].role/chars/tokens/contentHash/sectionRefs",
      ],
    });
  }

  if (!hasExactCache) {
    requests.push({
      title: "Production of text prompt cache report",
      eventName: "prompt_cache_report",
      reason: "Provider usage Only cache token, There is no indication of which text sections are cacheed.",
      schema: [
        "traceId/sessionId/turnId/modelRequestId",
        "usage.input/output/total/cacheRead/cacheWrite",
        "segments[].messageIndex/role/source/contentHash/tokens/cacheStatus/reason",
      ],
    });
  }

  if (observation.events.records.length === 0) {
    requests.push({
      title: "Increased development period Session event JSONL sink",
      eventName: "session_event_jsonl_sink",
      reason: "Structured logs are more like diagnostic index; Session events It is the restore trace The source of facts.",
      schema: [
        "append-only JSONL through SessionEventSink",
        "same envelope fields as existing structured log sinks",
        "redacted artifact refs for large payloads",
      ],
    });
  }

  return requests;
}
