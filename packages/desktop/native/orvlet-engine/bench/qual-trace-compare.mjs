#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Compares two ORVLET_N05_TOKEN_TRACE files (one JSON line per forward: past, length, top-2 ids and
// logits) produced by the same request sequence. A forward with length > 1 that follows a decode
// step (or starts the file) opens a request; the last prefill forward of a request yields its first
// generated token and each following length-1 forward yields the next. For every request this
// prints the first index where the greedy tokens differ and both runs' top-2 margins there.
//
//   node qual-trace-compare.mjs <reference trace> <candidate trace> [tokens=64]
import { readFileSync } from "node:fs";

const limit = Number(process.argv[4] ?? 64);
function requests(path) {
  const forwards = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const out = [];
  let current;
  for (const forward of forwards) {
    if (forward.length > 1) {
      // Prefill chunks of one prompt continue at past = previous past + length.
      const continues = current && current.decode.length === 0 && current.lastPrefill
        && forward.past === current.lastPrefill.past + current.lastPrefill.length;
      if (!continues) out.push((current = { promptTokens: 0, lastPrefill: undefined, decode: [] }));
      current.promptTokens = forward.past + forward.length;
      current.lastPrefill = forward;
    } else if (current) {
      current.decode.push(forward);
    }
  }
  return out.map((request) => ({ promptTokens: request.promptTokens, steps: [request.lastPrefill, ...request.decode] }));
}

const reference = requests(process.argv[2]);
const candidate = requests(process.argv[3]);
const report = [];
for (let index = 0; index < Math.min(reference.length, candidate.length); index++) {
  const a = reference[index].steps.slice(0, limit), b = candidate[index].steps.slice(0, limit);
  const n = Math.min(a.length, b.length);
  let divergence = -1;
  for (let step = 0; step < n; step++) if (a[step].top1 !== b[step].top1) { divergence = step; break; }
  const margins = a.slice(0, n).map((s) => s.margin);
  report.push({
    request: index,
    promptTokens: [reference[index].promptTokens, candidate[index].promptTokens],
    comparedTokens: n,
    firstDivergence: divergence,
    at: divergence >= 0 ? {
      reference: { top1: a[divergence].top1, top2: a[divergence].top2, margin: a[divergence].margin },
      candidate: { top1: b[divergence].top1, top2: b[divergence].top2, margin: b[divergence].margin },
    } : undefined,
    // Before divergence the logits differ only numerically; the largest top-1 logit difference shows how far.
    maxTop1LogitDelta: Number(Math.max(...a.slice(0, divergence >= 0 ? divergence : n).map((s, i) => Math.abs(s.logit1 - b[i].logit1)), 0).toFixed(5)),
    minReferenceMargin: Number(Math.min(...margins).toFixed(5)),
  });
}
console.log(JSON.stringify({ requests: [reference.length, candidate.length], report }, null, 1));
