// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure comparison logic for the logit noise-floor gate (ledger row 2154;
// specs/engine-logit-noise-floor-row-2154.md). No engine, no filesystem: a dump in, a verdict out.
// The CLI that produces and compares dumps is scripts/logit-noise-floor.mjs.

import { createHash } from "node:crypto";

export const DUMP_SCHEMA = "orvlet.logit-dump/1";
export const FLOORS_SCHEMA = "orvlet.logit-floors/1";
export const GATE_SCHEMA = "orvlet.logit-gate/1";
export const PROMPT_SET_ID = "orvlet-logit-prompts/1";

/** The fixed prompt set: stable ids, code, prose, SQL, Unicode and one chunked-prefill passage. */
export const PROMPT_SET = Object.freeze([
  { id: "python-add", text: "def add(a, b):\n    return a + b\n" },
  { id: "python-loop", text: "for i in range(10):\n    print(i * i)\n" },
  { id: "prose-capital", text: "The capital of France is" },
  { id: "sql-users", text: "SELECT id, name FROM users WHERE active = 1 ORDER BY name;" },
  { id: "unicode", text: "한국어와 emoji 🚀, accents café — the same bytes, counted twice." },
  {
    id: "mixed-passage",
    text:
      "A parser turns bytes into a tree. The lexer skips whitespace, folds line endings and keeps the " +
      "position of every token so an error can name a line and a column. The parser then builds the " +
      "smallest tree that explains the tokens: a call, a field, a binary expression. When a rule fails, " +
      "the error must say what was expected and what was found, not merely that parsing failed. A good " +
      "diagnostic is a small proof: the shortest input that reaches the failure, the token that broke " +
      "the expectation, and the repair a person can make. The formatter and the type checker read the " +
      "same tree, so a change to one must not quietly change the meaning another sees. Tests pin the " +
      "tree, the diagnostics and the formatted text, because a parser that is merely fast is not yet a " +
      "parser a person can trust. Performance follows correctness here: parse the corpus, measure the " +
      "slowest file, then remove the allocation the profile names.",
  },
]);

/** Canonical JSON: object keys sorted, no whitespace. Used for identity hashes. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** SHA-256 of the prompt set's ids and texts, independent of file formatting. */
export function promptSetSha256(prompts = PROMPT_SET) {
  return sha256Hex(canonicalJson(prompts.map(({ id, text }) => ({ id, text }))));
}

function tokenKey(entry) {
  if (Array.isArray(entry?.bytes)) return `b:${entry.bytes.join(",")}`;
  if (typeof entry?.token === "string") return `s:${entry.token}`;
  return "?";
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)));
  return sorted[index];
}

function summarise(deltas) {
  const sorted = [...deltas].sort((a, b) => a - b);
  const sum = deltas.reduce((total, delta) => total + delta, 0);
  return {
    comparisons: deltas.length,
    maxDelta: sorted.length ? sorted[sorted.length - 1] : 0,
    mean: deltas.length ? sum / deltas.length : 0,
    p99: percentile(sorted, 0.99),
  };
}

/** A token in one ranked list but not the other may only be a k-th boundary difference within the bound. */
function boundaryViolation(only, otherValues, bound, where, violations) {
  const floorOfList = otherValues.length ? Math.min(...otherValues) : Number.POSITIVE_INFINITY;
  if (only.logprob > floorOfList + bound) {
    violations.push({
      kind: "top-k-membership",
      ...where,
      token: only.token,
      logprob: only.logprob,
      detail: `present only on one side with ${only.logprob.toFixed(6)}, above the other side's k-th value ${floorOfList.toFixed(6)} by more than ${bound}`,
      delta: only.logprob - floorOfList,
    });
  }
}

function numericCheck(baselineValue, candidateValue, bound, where, deltas, violations) {
  const delta = Math.abs(candidateValue - baselineValue);
  deltas.push(delta);
  if (delta > bound) {
    violations.push({
      kind: "logit-delta",
      ...where,
      delta,
      detail: `|${candidateValue.toFixed(8)} - ${baselineValue.toFixed(8)}| = ${delta.toFixed(8)} > ${bound}`,
    });
  }
}

function ranked(entries) {
  const unique = new Map();
  for (const entry of entries) {
    const key = tokenKey(entry);
    if (!unique.has(key) || entry.logprob > unique.get(key).logprob) unique.set(key, entry);
  }
  return [...unique.values()].sort((a, b) => b.logprob - a.logprob || tokenKey(a).localeCompare(tokenKey(b)));
}

/** Rank inversions beyond the noise floor (the reorder gate's decision-stability check). */
function rankCheck(baselineEntries, candidateEntries, floor, where, violations, notes) {
  const before = ranked(baselineEntries);
  const after = ranked(candidateEntries);
  const afterRank = new Map(after.map((entry, index) => [tokenKey(entry), index]));
  const beforeValue = new Map(before.map((entry) => [tokenKey(entry), entry.logprob]));
  for (let left = 0; left < before.length; left++) {
    for (let right = left + 1; right < before.length; right++) {
      const a = tokenKey(before[left]);
      const b = tokenKey(before[right]);
      if (!afterRank.has(a) || !afterRank.has(b)) continue;
      if (afterRank.get(a) < afterRank.get(b)) continue;
      const gap = Math.abs(beforeValue.get(a) - beforeValue.get(b));
      const detail = `${before[left].token} and ${before[right].token} swapped order; their baseline gap is ${gap.toFixed(8)}`;
      if (gap > floor) violations.push({ kind: "rank-inversion", ...where, delta: gap, detail });
      else notes.push(`tie inversion within the ${floor} floor: ${detail}`);
    }
  }
}

function comparePrefill(baselineModel, candidateModel, options, deltas, violations, notes) {
  const bounds = { prompt: null, section: "prefill", position: 0 };
  const candidatePrompts = new Map(candidateModel.prefill.map((entry) => [entry.prompt, entry]));
  for (const baselinePrompt of baselineModel.prefill) {
    const candidatePrompt = candidatePrompts.get(baselinePrompt.prompt);
    if (!candidatePrompt) {
      violations.push({ kind: "prompt-missing", ...bounds, prompt: baselinePrompt.prompt, delta: 0, detail: "the candidate dump has no entry for this prompt" });
      continue;
    }
    if (baselinePrompt.positions.length !== candidatePrompt.positions.length) {
      violations.push({ kind: "position-count", ...bounds, prompt: baselinePrompt.prompt, delta: baselinePrompt.positions.length - candidatePrompt.positions.length, detail: "the two dumps scored a different number of prompt tokens" });
    }
    const length = Math.min(baselinePrompt.positions.length, candidatePrompt.positions.length);
    for (let position = 1; position < length; position++) {
      const before = baselinePrompt.positions[position];
      const after = candidatePrompt.positions[position];
      if (!before || !after) {
        violations.push({ kind: "position-missing", ...bounds, prompt: baselinePrompt.prompt, position, delta: 0, detail: "one side has no entry at this prompt position" });
        continue;
      }
      const where = { prompt: baselinePrompt.prompt, section: "prefill", position, token: before.token };
      numericCheck(before.logprob, after.logprob, options.bound, where, deltas, violations);
      const beforeTop = new Map((before.top ?? []).map((entry) => [tokenKey(entry), entry]));
      const afterTop = new Map((after.top ?? []).map((entry) => [tokenKey(entry), entry]));
      for (const [key, entry] of beforeTop) {
        const other = afterTop.get(key);
        if (other) numericCheck(entry.logprob, other.logprob, options.bound, { ...where, token: entry.token }, deltas, violations);
        else boundaryViolation(entry, [...afterTop.values()].map((item) => item.logprob), options.bound, { ...where, token: entry.token }, violations);
      }
      for (const [key, entry] of afterTop) {
        if (!beforeTop.has(key)) boundaryViolation(entry, [...beforeTop.values()].map((item) => item.logprob), options.bound, { ...where, token: entry.token }, violations);
      }
      if (options.mode === "reorder") {
        const rankedBefore = [...(before.top ?? []), before];
        const rankedAfter = [...(after.top ?? []), after];
        rankCheck(rankedBefore, rankedAfter, options.floor, { ...where, prompt: baselinePrompt.prompt }, violations, notes);
      }
    }
  }
}

function compareDecode(baselineModel, candidateModel, options, deltas, violations, notes) {
  const candidatePrompts = new Map(candidateModel.decode.map((entry) => [entry.prompt, entry]));
  for (const baselinePrompt of baselineModel.decode) {
    const candidatePrompt = candidatePrompts.get(baselinePrompt.prompt);
    if (!candidatePrompt) {
      violations.push({ kind: "prompt-missing", section: "decode", prompt: baselinePrompt.prompt, position: 0, delta: 0, detail: "the candidate dump has no entry for this prompt" });
      continue;
    }
    const length = Math.min(baselinePrompt.tokens.length, candidatePrompt.tokens.length);
    for (let position = 0; position < length; position++) {
      const where = { prompt: baselinePrompt.prompt, section: "decode", position, token: baselinePrompt.tokens[position] };
      if (baselinePrompt.tokens[position] !== candidatePrompt.tokens[position]) {
        violations.push({
          kind: "sequence-diverged",
          ...where,
          delta: 0,
          detail: `greedy decoding chose '${candidatePrompt.tokens[position]}' where the baseline chose '${baselinePrompt.tokens[position]}'; later positions are not comparable`,
        });
        break;
      }
      numericCheck(baselinePrompt.logprobs[position], candidatePrompt.logprobs[position], options.bound, where, deltas, violations);
      const beforeTop = new Map((baselinePrompt.top[position] ?? []).map((entry) => [tokenKey(entry), entry]));
      const afterTop = new Map((candidatePrompt.top[position] ?? []).map((entry) => [tokenKey(entry), entry]));
      for (const [key, entry] of beforeTop) {
        const other = afterTop.get(key);
        if (other) numericCheck(entry.logprob, other.logprob, options.bound, { ...where, token: entry.token }, deltas, violations);
        else boundaryViolation(entry, [...afterTop.values()].map((item) => item.logprob), options.bound, { ...where, token: entry.token }, violations);
      }
      for (const [key, entry] of afterTop) {
        if (!beforeTop.has(key)) boundaryViolation(entry, [...beforeTop.values()].map((item) => item.logprob), options.bound, { ...where, token: entry.token }, violations);
      }
      if (options.mode === "reorder") {
        rankCheck([...baselinePrompt.top[position]], [...candidatePrompt.top[position]], options.floor, { ...where, prompt: baselinePrompt.prompt }, violations, notes);
      }
    }
  }
}

/** Why two dumps cannot be compared at all; an empty list means they can. */
export function compareDumpIdentity(baseline, candidate) {
  const problems = [];
  if (baseline?.schema !== DUMP_SCHEMA || candidate?.schema !== DUMP_SCHEMA) problems.push(`both dumps must declare ${DUMP_SCHEMA}`);
  if (baseline?.promptSet?.sha256 !== candidate?.promptSet?.sha256) problems.push("the dumps were taken on different prompt sets");
  for (const key of ["top", "decodeTokens"]) {
    if (baseline?.settings?.[key] !== candidate?.settings?.[key]) problems.push(`the dumps used different settings.${key} (${baseline?.settings?.[key]} vs ${candidate?.settings?.[key]})`);
  }
  const candidateModels = new Map((candidate?.models ?? []).map((model) => [model.modelSha256, model]));
  for (const model of baseline?.models ?? []) {
    const other = candidateModels.get(model.modelSha256);
    if (!other) {
      problems.push(`the candidate dump has no ${model.name} with the baseline's files (model ${model.modelSha256})`);
      continue;
    }
    if (other.name !== model.name || other.format !== model.format) problems.push(`the candidate's ${model.name} is a different build (${other.format}, ${other.name})`);
  }
  return problems;
}

/** The floor for a model from a parsed floors file, or null when none was measured. */
export function floorFor(floors, model, mode) {
  const entry = (floors?.models ?? []).find((candidate) => candidate.modelSha256 === model.modelSha256);
  if (!entry) return null;
  if (mode === "reorder" && finite(entry.reorderFloor)) return { floor: entry.reorderFloor, source: "reorderFloor" };
  if (finite(entry.floor)) return { floor: entry.floor, source: "floor" };
  return null;
}

/**
 * The gate: compare a candidate dump with a baseline at twice the model's measured floor. Reorder
 * mode adds decision stability (no rank inversion beyond the floor, and no greedy divergence).
 */
export function compareDumps({ baseline, candidate, floors, mode = "change" }) {
  const report = {
    schema: GATE_SCHEMA,
    mode,
    verdict: "pass",
    floor: null,
    threshold: null,
    baseline: { engine: baseline?.engine?.sha256 ?? null, createdAt: baseline?.createdAt ?? null },
    candidate: { engine: candidate?.engine?.sha256 ?? null, createdAt: candidate?.createdAt ?? null },
    promptSet: baseline?.promptSet ?? null,
    models: [],
    reasons: [],
  };
  const identity = compareDumpIdentity(baseline, candidate);
  if (identity.length > 0) {
    report.verdict = "incomparable";
    report.reasons = identity;
    return report;
  }
  if (floors && floors.schema !== FLOORS_SCHEMA) {
    report.verdict = "incomparable";
    report.reasons = [`the floors file must declare ${FLOORS_SCHEMA}`];
    return report;
  }
  if (floors?.machine?.model && baseline?.machine?.model && floors.machine.model !== baseline.machine.model) {
    report.verdict = "incomparable";
    report.reasons = [`the floor was measured on ${floors.machine.model}, this dump is from ${baseline.machine.model}`];
    return report;
  }
  const thresholds = [];
  for (const model of baseline.models ?? []) {
    const other = candidate.models.find((entry) => entry.modelSha256 === model.modelSha256);
    const measured = floorFor(floors, model, mode);
    if (!measured) {
      report.models.push({ name: model.name, modelSha256: model.modelSha256, verdict: "incomparable", reason: "no measured noise floor for this model and machine" });
      report.verdict = "incomparable";
      continue;
    }
    const bound = 2 * measured.floor;
    thresholds.push(bound);
    const deltas = [];
    const violations = [];
    const notes = [];
    const options = { bound, floor: measured.floor, mode };
    comparePrefill(model, other, options, deltas, violations, notes);
    compareDecode(model, other, options, deltas, violations, notes);
    const stats = summarise(deltas);
    report.models.push({
      name: model.name,
      modelSha256: model.modelSha256,
      verdict: violations.length === 0 ? "pass" : "fail",
      floor: measured.floor,
      floorSource: measured.source,
      threshold: bound,
      ...stats,
      violationCount: violations.length,
      violations: violations.slice(0, 40),
      notes: notes.slice(0, 20),
    });
    if (violations.length > 0) report.verdict = "fail";
  }
  report.floor = thresholds.length ? Math.min(...thresholds) / 2 : null;
  report.threshold = thresholds.length ? Math.min(...thresholds) : null;
  if (report.models.length === 0) {
    report.verdict = "incomparable";
    report.reasons.push("the baseline dump holds no models");
  }
  return report;
}

/** The measured floor from two or more dumps of the same engine and models: the largest |Δ| seen. */
export function measureFloor({ runs, floors }) {
  const [first, ...rest] = runs;
  const models = [];
  const problems = [];
  for (const model of first?.models ?? []) {
    const deltas = [];
    const violations = [];
    const notes = [];
    for (const run of rest) {
      const other = (run.models ?? []).find((entry) => entry.modelSha256 === model.modelSha256);
      if (!other) {
        problems.push(`run ${run.createdAt} has no ${model.name}`);
        continue;
      }
      comparePrefill(model, other, { bound: Number.POSITIVE_INFINITY, floor: 0, mode: "change" }, deltas, violations, notes);
      compareDecode(model, other, { bound: Number.POSITIVE_INFINITY, floor: 0, mode: "change" }, deltas, violations, notes);
    }
    const stats = summarise(deltas);
    const diverged = violations.some((violation) => violation.kind === "sequence-diverged" || violation.kind === "prompt-missing" || violation.kind === "position-count");
    models.push({
      name: model.name,
      modelSha256: model.modelSha256,
      format: model.format,
      quantization: model.quantization,
      floor: stats.maxDelta,
      reorderFloor: null,
      ...stats,
      diverged,
      runs: runs.length,
    });
    if (diverged) problems.push(`${model.name}: the runs diverged, so this floor covers only the positions before the first divergence`);
  }
  return {
    schema: FLOORS_SCHEMA,
    measuredAt: floors?.measuredAt ?? first?.createdAt ?? null,
    machine: first?.machine ?? null,
    engine: first?.engine ?? null,
    promptSet: first?.promptSet ?? null,
    settings: first?.settings ?? null,
    repeats: runs.length,
    models,
    problems,
  };
}

/** A one-line human verdict for a report. */
export function gateSummary(report) {
  if (report.verdict === "incomparable") return `incomparable: ${report.reasons.join("; ")}`;
  if (report.verdict === "fail") {
    return report.models
      .filter((model) => model.verdict === "fail")
      .map((model) => `${model.name}: ${model.violationCount} violation(s), max |Δ| ${model.maxDelta} against ${model.threshold} (2 x ${model.floor})`)
      .join("; ");
  }
  return report.models
    .map((model) => `${model.name}: max |Δ| ${model.maxDelta} within ${model.threshold} (2 x ${model.floor}), ${model.comparisons} comparisons`)
    .join("; ");
}
