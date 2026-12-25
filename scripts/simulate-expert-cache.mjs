#!/usr/bin/env node
// Row 2658 (specs/expert-cache-simulator.md): replays an engine expert-routing trace
// (ORVLET_ENGINE_EXPERT_TRACE=<file>, one line per routed call) against a cache of pinned experts plus
// a per-layer LRU (--lru-per-layer) or the engine's one shared slot pool (--pool-slots), and reports
// hit rate, miss bytes and a predicted decode rate, so a pin/LRU split or a per-expert byte size can
// be judged before anything is built.
//   node scripts/simulate-expert-cache.mjs <trace> --expert-mb 8.0 --lru-per-layer 34 [--pins 2584]
//        [--bandwidth-gbps 6] [--floor-seconds-per-token 0.36] [--layers-per-token 47] [--json]
//        [--live-misses N --live-calls N]   compare with the live run's miss count
//   node scripts/simulate-expert-cache.mjs <trace> --expert-mb 8.0 --groups pools.json   (one LRU per pool)
//   node scripts/simulate-expert-cache.mjs <trace> --expert-mb 8.0 --pool-slots 2336
// Trace line: `layer tokens syncNs fetchNs misses id,id,... gapNs`. A call's ids are de-duplicated
// (batch union) as the engine does. Origin: an earlier engine project's cache simulator and
// docs/m5max-route-trace-cache-sim.md (MIT; NOTICE.md). Nothing here touches the model or the network.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseTrace(text) {
  const calls = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.trim().split(" ");
    if (parts.length < 6) throw new Error(`Bad trace line: ${line.slice(0, 60)}`);
    calls.push({ layer: Number(parts[0]), tokens: Number(parts[1]), liveMisses: Number(parts[4]), ids: [...new Set(parts[5].split(",").filter(Boolean).map(Number))] });
  }
  return calls;
}

/**
 * Pins the `pins` most-used (layer, expert) pairs, then replays with a per-layer LRU of
 * `lruPerLayer`, one LRU shared by every layer (`poolSlots`), or one LRU per group of layers
 * (`groups`, the engine's pools when several bank shapes exist). Pins never occupy LRU capacity, so
 * a split is judged by changing `pins` and the LRU size on the same trace.
 */
export function simulate(calls, { pins = 0, lruPerLayer, poolSlots, groups, usePins = true }) {
  const mode = groups ? "groups" : poolSlots !== undefined ? "pool" : "per-layer";
  let groupOf = null;
  let pools = null;
  if (mode === "groups") {
    if (!Array.isArray(groups) || groups.length === 0) throw new RangeError("groups must be a non-empty array");
    groupOf = new Map();
    for (const [index, group] of groups.entries()) {
      if (!(group.slots >= 0)) throw new RangeError(`groups[${index}].slots must be >= 0`);
      for (const layer of group.layers ?? []) {
        if (groupOf.has(layer)) throw new RangeError(`layer ${layer} appears in two groups`);
        groupOf.set(layer, index);
      }
    }
    pools = groups.map(() => new Map());
  }
  if (mode === "pool" && !(poolSlots >= 0)) throw new RangeError("poolSlots must be >= 0");
  if (mode === "per-layer" && !(lruPerLayer >= 0)) throw new RangeError("lruPerLayer must be >= 0");
  const frequency = new Map();
  for (const call of calls) for (const id of call.ids) frequency.set(`${call.layer}:${id}`, (frequency.get(`${call.layer}:${id}`) ?? 0) + 1);
  const pinned = new Set(usePins && pins > 0 ? [...frequency.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, pins).map(([key]) => key) : []);
  const capacity = mode === "pool" ? poolSlots : mode === "per-layer" ? lruPerLayer : groups.reduce((sum, group) => sum + group.slots, 0);
  const lru = new Map();
  const caches = new Map();
  let hits = 0;
  let misses = 0;
  let missesPinFree = 0;
  for (const call of calls) {
    let cache;
    let limit = capacity;
    if (mode === "groups") {
      const index = groupOf.get(call.layer);
      if (index === undefined) throw new RangeError(`layer ${call.layer} is not in any group`);
      cache = pools[index];
      limit = groups[index].slots;
    } else if (mode === "pool") {
      cache = lru;
    } else {
      cache = caches.get(call.layer) ?? new Map();
      caches.set(call.layer, cache);
    }
    for (const id of call.ids) {
      const key = `${call.layer}:${id}`;
      if (pinned.has(key)) { hits += 1; continue; }
      if (cache.has(key)) { hits += 1; cache.delete(key); cache.set(key, true); continue; }
      misses += 1;
      missesPinFree += 1;
      if (limit > 0) {
        cache.set(key, true);
        if (cache.size > limit) cache.delete(cache.keys().next().value);
      }
    }
  }
  const total = hits + misses;
  return {
    mode,
    capacity,
    ...(mode === "groups" ? { groups: groups.map((group) => ({ layers: (group.layers ?? []).length, slots: group.slots, expertBytes: group.expertBytes ?? null })) } : {}),
    selections: total,
    hits,
    misses,
    hitRate: total === 0 ? 0 : hits / total,
    pinned: pinned.size,
    missesPinFree,
  };
}

/** Predicted decode rate: disk time for the misses plus a fixed non-disk floor per token. */
export function predictRate({ misses, tokens, expertBytes, bandwidthGBps, floorSecondsPerToken }) {
  if (!(tokens > 0) || !(bandwidthGBps > 0)) throw new RangeError("tokens and bandwidthGBps must be positive");
  const diskSeconds = (misses * expertBytes) / (bandwidthGBps * 1e9);
  const seconds = diskSeconds + tokens * floorSecondsPerToken;
  return { diskSeconds, tokensPerSecond: tokens / seconds, missBytes: misses * expertBytes };
}

function main(argv) {
  const options = { pins: 0, bandwidthGBps: 6, floor: 0.36, json: false };
  let path;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => { const value = argv[++index]; if (value === undefined) throw new Error(`${arg} needs a value`); return value; };
    if (arg === "--expert-mb") options.expertMB = Number(take());
    else if (arg === "--lru-per-layer") options.lruPerLayer = Number(take());
    else if (arg === "--pool-slots") options.poolSlots = Number(take());
    else if (arg === "--groups") options.groups = JSON.parse(readFileSync(resolve(take()), "utf8"));
    else if (arg === "--pins") options.pins = Number(take());
    else if (arg === "--bandwidth-gbps") options.bandwidthGBps = Number(take());
    else if (arg === "--floor-seconds-per-token") options.floor = Number(take());
    else if (arg === "--layers-per-token") options.layersPerToken = Number(take());
    else if (arg === "--live-misses") options.liveMisses = Number(take());
    else if (arg === "--live-calls") options.liveCalls = Number(take());
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else path = arg;
  }
  if (!path || options.expertMB === undefined) throw new Error("Usage: simulate-expert-cache.mjs <trace> --expert-mb N (--lru-per-layer N | --pool-slots N | --groups <json>) [options]");
  if (options.poolSlots === undefined && options.lruPerLayer === undefined && options.groups === undefined) throw new Error("One of --lru-per-layer, --pool-slots or --groups is required");
  const calls = parseTrace(readFileSync(resolve(path), "utf8"));
  const result = simulate(calls, options);
  const routedLayers = new Set(calls.map((call) => call.layer)).size;
  const layersPerToken = options.layersPerToken ?? Math.max(1, routedLayers);
  const decodeTokens = calls.filter((call) => call.tokens === 1).length / layersPerToken;
  const liveMisses = options.liveMisses ?? calls.reduce((sum, call) => sum + call.liveMisses, 0);
  const liveCalls = options.liveCalls ?? result.selections;
  const liveHitRate = liveCalls === 0 ? 0 : 1 - liveMisses / liveCalls;
  const report = {
    calls: calls.length,
    layers: routedLayers,
    ...result,
    liveMissesInTrace: liveMisses,
    liveCalls,
    liveHitRate,
  };
  report.hitRateDifferencePoints = (result.hitRate - report.liveHitRate) * 100;
  if (decodeTokens > 0) report.predicted = predictRate({ misses: result.misses, tokens: decodeTokens, expertBytes: options.expertMB * 1e6, bandwidthGBps: options.bandwidthGBps, floorSecondsPerToken: options.floor });
  if (options.json) console.log(JSON.stringify(report, null, 1));
  else {
    console.log(`${report.calls} routed calls, ${report.selections} expert selections, ${report.layers} layers, ${report.pinned} pinned, ${report.mode} capacity ${report.capacity}`);
    console.log(`simulated hit rate ${(result.hitRate * 100).toFixed(1)}%  (live in trace ${(report.liveHitRate * 100).toFixed(1)}%, difference ${report.hitRateDifferencePoints.toFixed(1)} points)`);
    if (report.predicted) console.log(`predicted decode ${report.predicted.tokensPerSecond.toFixed(2)} tok/s; miss bytes ${(report.predicted.missBytes / 1e9).toFixed(1)} GB`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2));
