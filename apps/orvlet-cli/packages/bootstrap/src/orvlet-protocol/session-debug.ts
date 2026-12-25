import {
  SessionEventType,
  type ModelNetworkStatusPayload,
  type SessionEvent,
  type TurnStartedPayload,
} from "@orvlet/contracts";
import {
  SESSION_DEBUG_LIMITS,
  calculateOutputTps,
  promptCacheMissCauseSchema,
  providerCacheControlsSchema,
  sessionDebugParamsSchema,
  orvletTaskNetworkDebugStatusFromPayload,
  type SessionDebugSnapshot,
} from "@orvlet/shared";
import { requireSession, type OrvletProtocolAgentServerContext } from "./server-types.js";

type SessionRecord = { app: { sessionId: string } };
interface Observation {
  snapshot: SessionDebugSnapshot;
  seenEvents: Set<string>;
  completedRequests: Set<string>;
  hasUnknownCacheUsage: boolean;
  /**
   * Runtime turn id -> the permanent user message id the conversation projection uses as the
   * product turn id (specs/task-run-trace-export.md, "Turn identity"). Bounded like `seenEvents`.
   */
  productTurnIds: Map<string, string>;
}
// Follow the track record CLI record Recycled, not hanging on chat projections, round facts or submitted in the input team list.
const observations = new WeakMap<SessionRecord, Observation>();
const MAX_HEADER_COUNT = 32;
const MAX_HEADER_VALUE_LENGTH = 512;
const MAX_MESSAGE_LENGTH = 2048;

function emptySnapshot(sessionId: string): SessionDebugSnapshot {
  return { sessionId, rounds: [], networkEntries: [], cache: null };
}
function remember(keys: Set<string>, key: string): boolean {
  if (keys.has(key)) return false;
  keys.add(key);
  if (keys.size > SESSION_DEBUG_LIMITS.dedupe) keys.delete(keys.values().next().value!);
  return true;
}
function boundedHeaders(headers: Record<string, string>): Record<string, string> {
  // adapter Disallerged; this is only limited to the volume of the debug response, not saved the original text, not copy the unlimited size headers.
  return Object.fromEntries(
    Object.entries(headers)
      .slice(0, MAX_HEADER_COUNT)
      .map(([key, value]) => [
        key.slice(0, MAX_HEADER_VALUE_LENGTH),
        value.slice(0, MAX_HEADER_VALUE_LENGTH),
      ]),
  );
}
function token(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function observationFor(record: SessionRecord): Observation {
  let observation = observations.get(record);
  if (!observation) {
    observation = {
      snapshot: emptySnapshot(record.app.sessionId),
      seenEvents: new Set(),
      completedRequests: new Set(),
      hasUnknownCacheUsage: false,
      productTurnIds: new Map(),
    };
    observations.set(record, observation);
  }
  return observation;
}

function observeTurnIdentity(record: SessionRecord, event: SessionEvent): void {
  if (event.type !== SessionEventType.TurnStarted || String(event.sessionId) !== record.app.sessionId) return;
  const messageId = (event.payload as TurnStartedPayload).messageId;
  if (!event.turnId || !messageId) return;
  const ids = observationFor(record).productTurnIds;
  ids.set(String(event.turnId), String(messageId));
  if (ids.size > SESSION_DEBUG_LIMITS.dedupe) ids.delete(ids.keys().next().value!);
}

export function observeSessionDebug(record: SessionRecord, event: SessionEvent): void {
  observeTurnIdentity(record, event);
  if (
    event.type !== SessionEventType.ModelNetworkStatus ||
    String(event.sessionId) !== record.app.sessionId
  )
    return;
  const payload = event.payload as ModelNetworkStatusPayload;
  const mapped = orvletTaskNetworkDebugStatusFromPayload({
    taskId: record.app.sessionId,
    traceId: event.traceId,
    eventId: String(event.id),
    payload: { ...payload, model: { providerId: payload.providerId, modelId: payload.modelId } },
  });
  if (!mapped) return;
  const observation = observationFor(record);
  if (!remember(observation.seenEvents, String(event.id))) return;
  const { type: _type, taskId: _taskId, eventId: _eventId, inputId: _inputId, ...entry } = mapped;
  const parsedAt = Date.parse(payload.timestamp);
  const recordedAt = Number.isFinite(parsedAt) ? parsedAt : event.timestamp.getTime();
  const state = observation.snapshot;
  state.networkEntries = [
    ...state.networkEntries,
    {
      ...entry,
      ...(typeof (payload as { providerRequestId?: unknown }).providerRequestId === "string" &&
      (payload as { providerRequestId: string }).providerRequestId.trim()
        ? { providerRequestId: (payload as { providerRequestId: string }).providerRequestId.trim().slice(0, 256) }
        : {}),
      recordedAt,
      // maxAttempts=0 It means unlimited re-testing, the old screener will lose it, and the load surface must be retained.
      maxAttempts: payload.maxAttempts,
      requestHeaders: boundedHeaders(entry.requestHeaders),
      responseHeaders: boundedHeaders(entry.responseHeaders),
      ...(entry.message ? { message: entry.message.slice(0, MAX_MESSAGE_LENGTH) } : {}),
    },
  ].slice(-SESSION_DEBUG_LIMITS.network);
  if (
    payload.type !== "model_request_completed" ||
    payload.querySource !== "main_turn" ||
    !remember(observation.completedRequests, payload.requestId)
  )
    return;
  const usage = payload.usage;
  const inputTokens = token(usage?.inputTokens);
  const outputTokens = token(usage?.outputTokens);
  // A count the provider's response did not carry is unknown, though the SDK reports it as 0
  // (specs/provider-cache-controls.md).
  const reported = payload.cacheUsageReport;
  const cacheReadTokens = reported?.read === false ? undefined : token(usage?.cacheReadTokens);
  const cacheWriteTokens = reported?.write === false ? undefined : token(usage?.cacheWriteTokens);
  const duration = token(payload.durationMs);
  // The provider's first delta when measured (specs/request-timing.md): a local think-tag parser can
  // hold the visible first content until the end, which would make the rate meaningless.
  const first = token(payload.streamCadence?.firstDeltaMs) ?? token(payload.timeToFirstContentMs);
  const generationDurationMs =
    duration !== undefined && first !== undefined && duration > first ? duration - first : null;
  const timing = requestTiming(payload);
  observation.hasUnknownCacheUsage ||= inputTokens === undefined || cacheReadTokens === undefined;
  const previous = state.cache;
  const totalInputTokens = (previous?.totalInputTokens ?? 0) + (inputTokens ?? 0);
  const totalCacheReadTokens = (previous?.totalCacheReadTokens ?? 0) + (cacheReadTokens ?? 0);
  const requestIndex = (previous?.hitRateRequestCount ?? 0) + 1;
  state.cache = {
    hitRateRequestCount: requestIndex,
    totalInputTokens,
    totalCacheReadTokens,
    hitRate:
      !observation.hasUnknownCacheUsage && totalInputTokens > 0
        ? totalCacheReadTokens / totalInputTokens
        : null,
  };
  const cacheCause = promptCacheMissCauseSchema.safeParse(payload.cacheMissCause);
  // What the request sent, from its own bytes (specs/provider-cache-controls.md).
  const cacheControls = providerCacheControlsSchema.safeParse(payload.cacheControls);
  state.rounds = [
    ...state.rounds,
    {
      eventKey: String(event.id),
      requestId: payload.requestId,
      ...(payload.providerRequestId?.trim()
        ? { providerRequestId: payload.providerRequestId.trim().slice(0, 256) }
        : {}),
      // The conversation rows name a turn by its user message id; the runtime id is only a fallback.
      ...(payload.turnId
        ? { turnId: observation.productTurnIds.get(String(payload.turnId)) ?? String(payload.turnId) }
        : {}),
      ...(timing ? { timing } : {}),
      requestIndex,
      recordedAt,
      ...(cacheCause.success ? { cacheMissCause: cacheCause.data } : {}),
      ...(cacheControls.success ? { cacheControls: cacheControls.data } : {}),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens:
          token(usage?.totalTokens) ??
          (inputTokens !== undefined && outputTokens !== undefined
            ? inputTokens + outputTokens
            : undefined),
        reasoningTokens: token(usage?.reasoningTokens),
        cachedInputTokens: cacheReadTokens,
        cachedWriteInputTokens: cacheWriteTokens,
      },
      hitRate:
        inputTokens !== undefined && inputTokens > 0 && cacheReadTokens !== undefined
          ? cacheReadTokens / inputTokens
          : null,
      generationDurationMs,
      tokensPerSecond: calculateOutputTps(outputTokens, generationDurationMs),
    },
  ]
    .slice(-SESSION_DEBUG_LIMITS.rounds)
    .map((round, index, rounds) =>
      // Only the latest rounds keep their per-delta gaps; older ones keep the summary numbers.
      index < rounds.length - SESSION_DEBUG_LIMITS.cadenceRounds && round.timing?.cadence?.intervalsMs
        ? { ...round, timing: { ...round.timing, cadence: withoutIntervals(round.timing.cadence) } }
        : round,
    );
}

type RoundTiming = NonNullable<SessionDebugSnapshot["rounds"][number]["timing"]>;
type RoundCadence = NonNullable<RoundTiming["cadence"]>;

function withoutIntervals(cadence: RoundCadence): RoundCadence {
  const { intervalsMs: _intervals, ...rest } = cadence;
  return rest;
}

/** Queue, first-token and cadence numbers of a completed request (specs/request-timing.md). */
function requestTiming(
  payload: Extract<ModelNetworkStatusPayload, { type: "model_request_completed" }>,
): RoundTiming | undefined {
  const timing: RoundTiming = {};
  const admissionWaitMs = token(payload.admissionWaitMs);
  const firstEventMs = token(payload.timeToFirstProviderEventMs);
  const firstContentMs = token(payload.timeToFirstContentMs);
  const durationMs = token(payload.durationMs);
  if (admissionWaitMs !== undefined) timing.admissionWaitMs = admissionWaitMs;
  if (firstEventMs !== undefined) timing.firstEventMs = firstEventMs;
  if (firstContentMs !== undefined) timing.firstContentMs = firstContentMs;
  if (durationMs !== undefined) timing.durationMs = durationMs;
  const cadence = payload.streamCadence;
  if (cadence && Number.isFinite(cadence.deltaCount)) {
    timing.cadence = {
      deltaCount: cadence.deltaCount,
      firstDeltaMs: token(cadence.firstDeltaMs) ?? 0,
      intervalsMs: cadence.intervalsMs
        .filter((gap) => Number.isFinite(gap) && gap >= 0)
        .slice(0, SESSION_DEBUG_LIMITS.cadenceIntervals),
      truncated: cadence.truncated,
      meanMs: token(cadence.meanMs) ?? 0,
      p50Ms: token(cadence.p50Ms) ?? 0,
      p95Ms: token(cadence.p95Ms) ?? 0,
      maxMs: token(cadence.maxMs) ?? 0,
      stddevMs: token(cadence.stddevMs) ?? 0,
    };
  }
  return Object.keys(timing).length > 0 ? timing : undefined;
}

export function readSessionDebug(record: SessionRecord): SessionDebugSnapshot {
  return observations.get(record)?.snapshot ?? emptySnapshot(record.app.sessionId);
}

export function querySessionDebug(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): SessionDebugSnapshot {
  const params = sessionDebugParamsSchema.parse(rawParams);
  return readSessionDebug(requireSession(context, params.sessionId));
}
