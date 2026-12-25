// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
export interface DecisionReliabilityBin {
  lower: number;
  upper: number;
  count: number;
  meanProbability: number | null;
  accuracy: number | null;
}
export interface DecisionCalibrationMetrics {
  count: number;
  brier: number;
  logLoss: number;
  accuracy: number;
  expectedCalibrationError: number;
  reliability: DecisionReliabilityBin[];
}
export type CalibrationRow = {
  inputHash: string;
  sampleHash: string;
  probabilities: number[];
  gold: number;
};
export function transformed(ps: number[], temperature: number): number[] {
  const logits = ps.map((p) => Math.log(Math.max(p, 1e-15)) / temperature),
    max = Math.max(...logits);
  const exp = logits.map((v) => Math.exp(v - max)),
    sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((v) => v / sum);
}
export function metrics(rows: CalibrationRow[], temperature: number): DecisionCalibrationMetrics {
  const reliability: DecisionReliabilityBin[] = Array.from({ length: 10 }, (_, i) => ({
    lower: i / 10,
    upper: (i + 1) / 10,
    count: 0,
    meanProbability: null,
    accuracy: null,
  }));
  const sums = reliability.map(() => ({ probability: 0, correct: 0 }));
  let brier = 0,
    logLoss = 0,
    correct = 0;
  for (const r of rows) {
    const ps = temperature === 1 ? r.probabilities : transformed(r.probabilities, temperature);
    const best = ps.indexOf(Math.max(...ps)),
      probability = ps[best]!,
      hit = Number(best === r.gold);
    brier += ps.reduce((sum, p, i) => sum + (p - Number(i === r.gold)) ** 2, 0);
    logLoss -= Math.log(Math.max(ps[r.gold]!, 1e-15));
    correct += hit;
    const i = Math.min(9, Math.floor(probability * 10));
    reliability[i]!.count++;
    sums[i]!.probability += probability;
    sums[i]!.correct += hit;
  }
  let ece = 0;
  for (let i = 0; i < 10; i++) {
    const b = reliability[i]!;
    if (b.count) {
      b.meanProbability = sums[i]!.probability / b.count;
      b.accuracy = sums[i]!.correct / b.count;
      ece += (b.count / rows.length) * Math.abs(b.meanProbability - b.accuracy);
    }
  }
  return {
    count: rows.length,
    brier: brier / rows.length,
    logLoss: logLoss / rows.length,
    accuracy: correct / rows.length,
    expectedCalibrationError: ece,
    reliability,
  };
}
