// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Ring-buffer Apple Silicon UMA RSS/CPU pressure monitor (`specs/qwen-execution-hardening.md` §14).
// Pure pull-sampled ring buffer (zero background timers, zero synchronous I/O) that detects
// sustained RSS spikes and signals microcompaction before swap thrash.

export interface MemoryPressureSample {
  readonly timestampMs: number;
  readonly rssBytes: number;
  readonly cpuPercent?: number;
}

export interface MemoryPressureMonitorConfig {
  /** Ring-buffer capacity (default 16 samples). */
  readonly capacity?: number;
  /** RSS threshold in bytes above which pressure is considered elevated (default 4 GiB). */
  readonly rssThresholdBytes?: number;
  /** Consecutive elevated samples required before triggering sustained pressure (default 2). */
  readonly sustainedSamples?: number;
  /** Single-step RSS jump in bytes that triggers immediate spike pressure (default 512 MiB). */
  readonly spikeDeltaBytes?: number;
  /** Optional CPU % ceiling above which elevated RSS counts as high contention (default 85). */
  readonly cpuSpikePercent?: number;
}

export interface MemoryPressureAssessment {
  readonly triggered: boolean;
  readonly reason: "normal" | "sustained_rss_pressure" | "rss_spike" | "rss_cpu_contention";
  readonly sampleCount: number;
  readonly currentRssBytes: number;
  readonly peakRssBytes: number;
  readonly averageRssBytes: number;
}

const DEFAULT_CAPACITY = 16;
const DEFAULT_RSS_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_SUSTAINED_SAMPLES = 2;
const DEFAULT_SPIKE_DELTA_BYTES = 512 * 1024 * 1024;
const DEFAULT_CPU_SPIKE_PERCENT = 85;

export class MemoryPressureMonitor {
  private readonly capacity: number;
  private readonly rssThresholdBytes: number;
  private readonly sustainedSamples: number;
  private readonly spikeDeltaBytes: number;
  private readonly cpuSpikePercent: number;
  private readonly ring: MemoryPressureSample[] = [];
  private cursor = 0;
  private count = 0;

  constructor(config: MemoryPressureMonitorConfig = {}) {
    this.capacity = Math.max(2, Math.floor(config.capacity ?? DEFAULT_CAPACITY));
    this.rssThresholdBytes = Math.max(1, config.rssThresholdBytes ?? DEFAULT_RSS_THRESHOLD_BYTES);
    this.sustainedSamples = Math.max(1, Math.floor(config.sustainedSamples ?? DEFAULT_SUSTAINED_SAMPLES));
    this.spikeDeltaBytes = Math.max(1, config.spikeDeltaBytes ?? DEFAULT_SPIKE_DELTA_BYTES);
    this.cpuSpikePercent = Math.max(1, config.cpuSpikePercent ?? DEFAULT_CPU_SPIKE_PERCENT);
  }

  record(sample: MemoryPressureSample): MemoryPressureAssessment {
    const normalized: MemoryPressureSample = {
      timestampMs: Number.isFinite(sample.timestampMs) ? sample.timestampMs : Date.now(),
      rssBytes: Math.max(0, Number.isFinite(sample.rssBytes) ? sample.rssBytes : 0),
      ...(sample.cpuPercent !== undefined && Number.isFinite(sample.cpuPercent)
        ? { cpuPercent: Math.max(0, sample.cpuPercent) }
        : {}),
    };
    this.ring[this.cursor] = normalized;
    this.cursor = (this.cursor + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;
    return this.assess();
  }

  /** Pulls one process RSS snapshot via `process.memoryUsage().rss` without creating any timers. */
  sampleProcess(nowMs: number = Date.now(), cpuPercent?: number): MemoryPressureAssessment {
    const rssBytes = typeof process !== "undefined" && typeof process.memoryUsage === "function"
      ? process.memoryUsage().rss
      : 0;
    return this.record({ timestampMs: nowMs, rssBytes, ...(cpuPercent !== undefined ? { cpuPercent } : {}) });
  }

  samples(): MemoryPressureSample[] {
    if (this.count === 0) return [];
    const start = this.count < this.capacity ? 0 : this.cursor;
    const ordered: MemoryPressureSample[] = [];
    for (let i = 0; i < this.count; i += 1) {
      ordered.push(this.ring[(start + i) % this.capacity]!);
    }
    return ordered;
  }

  assess(): MemoryPressureAssessment {
    const ordered = this.samples();
    if (ordered.length === 0) {
      return {
        triggered: false,
        reason: "normal",
        sampleCount: 0,
        currentRssBytes: 0,
        peakRssBytes: 0,
        averageRssBytes: 0,
      };
    }
    let sum = 0;
    let peak = 0;
    for (const s of ordered) {
      sum += s.rssBytes;
      if (s.rssBytes > peak) peak = s.rssBytes;
    }
    const current = ordered[ordered.length - 1]!;
    const previous = ordered.length >= 2 ? ordered[ordered.length - 2] : undefined;
    const averageRssBytes = Math.round(sum / ordered.length);

    let consecutiveHigh = 0;
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      if (ordered[i]!.rssBytes >= this.rssThresholdBytes) consecutiveHigh += 1;
      else break;
    }

    if (consecutiveHigh >= this.sustainedSamples) {
      return {
        triggered: true,
        reason: "sustained_rss_pressure",
        sampleCount: ordered.length,
        currentRssBytes: current.rssBytes,
        peakRssBytes: peak,
        averageRssBytes,
      };
    }

    if (
      previous !== undefined &&
      current.rssBytes >= this.rssThresholdBytes * 0.75 &&
      current.rssBytes - previous.rssBytes >= this.spikeDeltaBytes
    ) {
      return {
        triggered: true,
        reason: "rss_spike",
        sampleCount: ordered.length,
        currentRssBytes: current.rssBytes,
        peakRssBytes: peak,
        averageRssBytes,
      };
    }

    if (
      current.rssBytes >= this.rssThresholdBytes * 0.85 &&
      current.cpuPercent !== undefined &&
      current.cpuPercent >= this.cpuSpikePercent
    ) {
      return {
        triggered: true,
        reason: "rss_cpu_contention",
        sampleCount: ordered.length,
        currentRssBytes: current.rssBytes,
        peakRssBytes: peak,
        averageRssBytes,
      };
    }

    return {
      triggered: false,
      reason: "normal",
      sampleCount: ordered.length,
      currentRssBytes: current.rssBytes,
      peakRssBytes: peak,
      averageRssBytes,
    };
  }
}
