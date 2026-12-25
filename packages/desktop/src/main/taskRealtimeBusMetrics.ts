// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `#3366` / `#3492` — Pure-CPU `TaskRealtimeBus` runtime instrumentation (`specs/council-r3-predmg-opera-bus-and-launch.md`).
// Bounded-memory ring-buffer latency histograms (p50/p95/p99), per-channel publish/deliver/drop
// counters, queue high-water marks, subscriber counts, and feedback-loop anomaly detection.

export interface TaskRealtimeBusMetricsOptions {
  readonly maxLatencySamples?: number;
  readonly loopWindowMs?: number;
  readonly loopBurstThreshold?: number;
  readonly maxTrackedScopes?: number;
  readonly maxAnomalyHistory?: number;
  readonly nowMs?: () => number;
}

export interface LatencyHistogramSnapshot {
  readonly count: number;
  readonly sampleSize: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface ChannelMetricsSnapshot {
  readonly channel: string;
  readonly published: number;
  readonly delivered: number;
  readonly dropped: number;
  readonly dropReasons: Readonly<Record<string, number>>;
  readonly subscriberCount: number;
  readonly queueDepth: number;
  readonly queueHighWaterMark: number;
  readonly latency: LatencyHistogramSnapshot;
}

export interface BroadcastLoopAnomaly {
  readonly channel: string;
  readonly scopeKey: string;
  readonly countInWindow: number;
  readonly windowMs: number;
  readonly detectedAtMs: number;
  readonly selfTriggered: boolean;
}

export interface TaskRealtimeBusMetricsSnapshot {
  readonly totalPublished: number;
  readonly totalDelivered: number;
  readonly totalDropped: number;
  readonly loopDetected: boolean;
  readonly loopAnomalyCount: number;
  readonly recentLoopAnomalies: readonly BroadcastLoopAnomaly[];
  readonly channels: Readonly<Record<string, ChannelMetricsSnapshot>>;
}

export interface RecordPublishMeta {
  readonly originHostId?: string; readonly targetHostId?: string; readonly scopeKey?: string;
  readonly queueDepth?: number; readonly sequence?: number; readonly monotonicStream?: boolean;
}
export interface RecordDeliveryMeta {
  readonly deliveryPurpose?: "relay_owner" | "observer"; readonly sequence?: number; readonly scopeKey?: string;
}
export interface RecordDropMeta { readonly originHostId?: string; readonly scopeKey?: string; }

class BoundedLatencyRing {
  private readonly buffer: Float64Array;
  private writeIndex = 0;
  private totalCount = 0;
  private maxMs = 0;

  constructor(private readonly capacity: number) {
    this.buffer = new Float64Array(capacity);
  }

  record(latencyMs: number): void {
    const safe = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
    this.buffer[this.writeIndex] = safe;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    this.totalCount += 1;
    if (safe > this.maxMs) this.maxMs = safe;
  }

  snapshot(): LatencyHistogramSnapshot {
    const sampleSize = Math.min(this.totalCount, this.capacity);
    if (sampleSize === 0) return { count: 0, sampleSize: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    const sorted = Array.from(this.buffer.subarray(0, sampleSize)).sort((a, b) => a - b);
    return {
      count: this.totalCount,
      sampleSize,
      p50Ms: pickPercentile(sorted, 0.5),
      p95Ms: pickPercentile(sorted, 0.95),
      p99Ms: pickPercentile(sorted, 0.99),
      maxMs: this.maxMs,
    };
  }

  reset(): void {
    this.writeIndex = 0;
    this.totalCount = 0;
    this.maxMs = 0;
  }
}

function pickPercentile(sorted: readonly number[], quantile: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(quantile * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))]!;
}

interface MutableChannelState {
  published: number;
  delivered: number;
  dropped: number;
  dropReasons: Record<string, number>;
  subscriberCount: number;
  queueDepth: number;
  queueHighWaterMark: number;
  latency: BoundedLatencyRing;
}

interface ScopeBurstRing {
  timestamps: Float64Array;
  head: number;
  count: number;
  lastAlertAtMs: number;
}

const DUPLICATE_LOOP_DROP_REASONS = new Set(["duplicate_event_id", "duplicate_request"]);

export class TaskRealtimeBusMetrics {
  private readonly maxLatencySamples: number;
  private readonly loopWindowMs: number;
  private readonly loopBurstThreshold: number;
  private readonly maxTrackedScopes: number;
  private readonly maxAnomalyHistory: number;
  private readonly nowMs: () => number;

  private readonly channels = new Map<string, MutableChannelState>();
  private readonly scopeBursts = new Map<string, ScopeBurstRing>();
  private readonly lastSequenceByScope = new Map<string, number>();
  private readonly lastDeliverySeqByScope = new Map<string, number>();
  private readonly lastOriginByScope = new Map<string, string>();
  private readonly recentAnomalies: BroadcastLoopAnomaly[] = [];
  private loopAnomalyCount = 0;

  constructor(options: TaskRealtimeBusMetricsOptions = {}) {
    this.maxLatencySamples = Math.max(8, Math.min(4096, options.maxLatencySamples ?? 512));
    this.loopWindowMs = Math.max(10, options.loopWindowMs ?? 500);
    this.loopBurstThreshold = Math.max(3, options.loopBurstThreshold ?? 25);
    this.maxTrackedScopes = Math.max(16, options.maxTrackedScopes ?? 256);
    this.maxAnomalyHistory = Math.max(4, options.maxAnomalyHistory ?? 32);
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  private getOrCreateChannel(channel: string): MutableChannelState {
    let state = this.channels.get(channel);
    if (!state) {
      state = {
        published: 0, delivered: 0, dropped: 0, dropReasons: {},
        subscriberCount: 0, queueDepth: 0, queueHighWaterMark: 0,
        latency: new BoundedLatencyRing(this.maxLatencySamples),
      };
      this.channels.set(channel, state);
    }
    return state;
  }

  private setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (!map.has(key) && map.size >= this.maxTrackedScopes) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
  }

  setSubscriberCount(channel: string, count: number): void {
    this.getOrCreateChannel(channel).subscriberCount = Math.max(0, Math.trunc(count));
  }

  recordQueueDepth(channel: string, depth: number): void {
    const state = this.getOrCreateChannel(channel);
    const safe = Math.max(0, Math.trunc(depth));
    state.queueDepth = safe;
    if (safe > state.queueHighWaterMark) state.queueHighWaterMark = safe;
  }

  recordPublish(channel: string, meta: RecordPublishMeta = {}): void {
    const state = this.getOrCreateChannel(channel);
    state.published += 1;
    if (meta.queueDepth !== undefined) this.recordQueueDepth(channel, meta.queueDepth);
    const scope = meta.scopeKey ?? (meta.originHostId ? `${channel}:${meta.originHostId}` : channel);
    if (meta.originHostId && meta.targetHostId && meta.originHostId === meta.targetHostId) {
      this.checkBroadcastLoop(channel, scope, true);
      return;
    }
    if (meta.sequence !== undefined) {
      const seqKey = `${channel}:${scope}`;
      const prevSeq = this.lastSequenceByScope.get(seqKey);
      if (prevSeq !== undefined && meta.sequence <= prevSeq) {
        this.checkBroadcastLoop(channel, `${seqKey}:replay`, false);
        return;
      }
      this.setBounded(this.lastSequenceByScope, seqKey, meta.sequence);
    }
    if (meta.originHostId && !meta.monotonicStream) {
      const oscKey = meta.scopeKey ? `${channel}:${meta.scopeKey}` : channel;
      const prevOrigin = this.lastOriginByScope.get(oscKey);
      this.setBounded(this.lastOriginByScope, oscKey, meta.originHostId);
      if (prevOrigin !== undefined && prevOrigin !== meta.originHostId) {
        this.checkBroadcastLoop(channel, `${oscKey}:oscillation`, false);
      }
    }
  }

  recordDelivery(channel: string, latencyMs: number, targetHostId?: string, originHostId?: string, meta?: RecordDeliveryMeta): void {
    const state = this.getOrCreateChannel(channel);
    state.delivered += 1;
    state.latency.record(latencyMs);
    if (originHostId && targetHostId && originHostId === targetHostId) {
      if (meta?.deliveryPurpose === "relay_owner") {
        if (meta.sequence !== undefined) {
          const seqKey = `${channel}:relay:${meta.scopeKey ?? originHostId}`;
          const prevSeq = this.lastDeliverySeqByScope.get(seqKey);
          if (prevSeq !== undefined && meta.sequence <= prevSeq) this.checkBroadcastLoop(channel, `${seqKey}:replay`, true);
          else this.setBounded(this.lastDeliverySeqByScope, seqKey, meta.sequence);
        }
        return;
      }
      this.checkBroadcastLoop(channel, `${channel}:self:${originHostId}`, true);
    }
  }

  recordDrop(channel: string, reason: string, meta?: RecordDropMeta): void {
    const state = this.getOrCreateChannel(channel);
    state.dropped += 1;
    state.dropReasons[reason] = (state.dropReasons[reason] ?? 0) + 1;
    if (DUPLICATE_LOOP_DROP_REASONS.has(reason)) {
      this.checkBroadcastLoop(channel, `${channel}:duplicate:${meta?.scopeKey ?? meta?.originHostId ?? channel}`, true);
    }
  }

  private checkBroadcastLoop(channel: string, scopeKey: string, selfTriggered: boolean): void {
    const now = this.nowMs();
    let ring = this.scopeBursts.get(scopeKey);
    if (!ring) {
      ring = { timestamps: new Float64Array(this.loopBurstThreshold).fill(-Infinity), head: 0, count: 0, lastAlertAtMs: -Infinity };
      this.setBounded(this.scopeBursts, scopeKey, ring);
    }
    ring.timestamps[ring.head] = now;
    ring.head = (ring.head + 1) % this.loopBurstThreshold;
    ring.count = Math.min(ring.count + 1, this.loopBurstThreshold);
    if (ring.count < this.loopBurstThreshold) return;
    if (now - ring.timestamps[ring.head]! <= this.loopWindowMs && now - ring.lastAlertAtMs >= this.loopWindowMs) {
      ring.lastAlertAtMs = now;
      this.loopAnomalyCount += 1;
      if (this.recentAnomalies.length >= this.maxAnomalyHistory) this.recentAnomalies.shift();
      this.recentAnomalies.push({ channel, scopeKey, countInWindow: this.loopBurstThreshold, windowMs: this.loopWindowMs, detectedAtMs: now, selfTriggered });
    }
  }

  snapshot(): TaskRealtimeBusMetricsSnapshot {
    let totalPublished = 0;
    let totalDelivered = 0;
    let totalDropped = 0;
    const channels: Record<string, ChannelMetricsSnapshot> = {};
    for (const [channel, state] of this.channels) {
      totalPublished += state.published;
      totalDelivered += state.delivered;
      totalDropped += state.dropped;
      channels[channel] = {
        channel, published: state.published, delivered: state.delivered, dropped: state.dropped,
        dropReasons: { ...state.dropReasons }, subscriberCount: state.subscriberCount,
        queueDepth: state.queueDepth, queueHighWaterMark: state.queueHighWaterMark, latency: state.latency.snapshot(),
      };
    }
    return {
      totalPublished, totalDelivered, totalDropped,
      loopDetected: this.loopAnomalyCount > 0, loopAnomalyCount: this.loopAnomalyCount,
      recentLoopAnomalies: [...this.recentAnomalies], channels,
    };
  }

  reset(): void {
    for (const state of this.channels.values()) {
      state.published = 0; state.delivered = 0; state.dropped = 0; state.dropReasons = {};
      state.queueDepth = 0; state.queueHighWaterMark = 0; state.latency.reset();
    }
    this.scopeBursts.clear();
    this.lastSequenceByScope.clear();
    this.lastDeliverySeqByScope.clear();
    this.lastOriginByScope.clear();
    this.recentAnomalies.length = 0;
    this.loopAnomalyCount = 0;
  }
}

export interface InstrumentedBusTarget { readonly metrics?: TaskRealtimeBusMetrics; getMetricsSnapshot?: () => TaskRealtimeBusMetricsSnapshot; }
export interface TaskRealtimeBusInstrumentation<T extends InstrumentedBusTarget> {
  readonly bus: T; readonly metrics: TaskRealtimeBusMetrics;
  getSnapshot: () => TaskRealtimeBusMetricsSnapshot; reset: () => void;
}
/** Attaches or binds a `TaskRealtimeBusMetrics` inspector to a `TaskRealtimeBus` instance. */
export function instrumentTaskRealtimeBus<T extends InstrumentedBusTarget>(bus: T, options?: TaskRealtimeBusMetricsOptions): TaskRealtimeBusInstrumentation<T> {
  const metrics = bus.metrics ?? new TaskRealtimeBusMetrics(options);
  return { bus, metrics, getSnapshot: () => (bus.getMetricsSnapshot ? bus.getMetricsSnapshot() : metrics.snapshot()), reset: () => metrics.reset() };
}
