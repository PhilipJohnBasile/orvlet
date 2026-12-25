#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Compares a fresh original CPU reference (scripts/reference-hf2000-bert-*.py output) with the
// committed reference receipt for the same frozen HF2000 checkpoint (row 1458 sampled re-run).
// Identity, artifact hashes and token IDs must be identical; every numeric output must agree
// within the receipt's own recorded tolerance. Prints one JSON verdict; exit 1 on any mismatch.
// Run: node scripts/hf2000-compare-reference.mjs <committed.json> <fresh.json> [sanitized-out.json]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NUMERIC = new Set(["logits", "scores", "logit", "probability", "originalFloat32Probability"]);
const IGNORED = new Set(["referenceSeconds", "checkpoint", "privateReceiptSHA256", "coverageSHA256", "coverage"]);

// Python json.dumps(..., separators=(",", ":")) form used by the sanitizer: ASCII-escaped.
const pythonJson = (value) =>
  JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const sha256 = (value) => createHash("sha256").update(pythonJson(value)).digest("hex");
const VECTORS = ["input_ids", "token_type_ids", "attention_mask"];

// Committed MLM references are SANITIZED_REFERENCE_SUMMARY derivatives: fixture text and full
// input vectors are replaced by SHA256 of their JSON value. Apply the same derivation to a fresh
// complete reference so the two compare value for value without publishing fixture text.
export function sanitizeLike(committed, fresh) {
  if (committed.format !== "SANITIZED_REFERENCE_SUMMARY") return fresh;
  const sanitizeCase = (template, item) => {
    const out = {};
    for (const [key, value] of Object.entries(item)) {
      if (typeof value === "string" && `${key}SHA256` in template) out[`${key}SHA256`] = sha256(value);
      else if (VECTORS.includes(key)) {
        if (`${key}SHA256` in template) out[`${key}SHA256`] = sha256(value);
        if (key === "input_ids" && "inputTokens" in template) out.inputTokens = value.length;
      } else if (key === "predictions") {
        out.predictions = value.map((prediction) => ({
          ...prediction,
          ...(prediction.candidates
            ? { candidates: prediction.candidates.map(({ text, ...candidate }) =>
                text === undefined ? candidate : { decodedTextSHA256: sha256(text), ...candidate }) }
            : {}),
        }));
      } else if (key in template || key === "name") out[key] = value;
    }
    for (const key of Object.keys(out)) if (!(key in template)) delete out[key];
    return out;
  };
  return {
    ...fresh,
    cases: fresh.cases.map((item, index) => sanitizeCase(committed.cases[index] ?? {}, item)),
    ...(fresh.cancellationCase ? { cancellationCase: sanitizeCase(committed.cancellationCase ?? {}, fresh.cancellationCase) } : {}),
    checkpoint: "<exact-checkpoint>",
    format: committed.format,
  };
}

export function compareReferences(committed, fresh, tolerance = committed.tolerance ?? 0.001) {
  const probabilityTolerance = committed.probabilityTolerance ?? tolerance;
  const problems = [];
  let numbers = 0;
  let exact = 0;
  let maxAbs = 0;
  const walk = (a, b, path, numeric) => {
    if (typeof a === "number" && typeof b === "number" && numeric) {
      numbers += 1;
      const diff = Math.abs(a - b);
      if (diff === 0) exact += 1;
      maxAbs = Math.max(maxAbs, diff);
      const limit = /robability/u.test(numeric) ? probabilityTolerance : tolerance;
      if (!(diff <= limit)) problems.push(`${path}: ${a} vs ${b} (limit ${limit})`);
      return;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
        problems.push(`${path}: array shape differs`);
        return;
      }
      a.forEach((value, index) => walk(value, b[index], `${path}[${index}]`, numeric));
      return;
    }
    if (a && typeof a === "object" && b && typeof b === "object") {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (IGNORED.has(key)) continue;
        if (!(key in a) || !(key in b)) {
          problems.push(`${path}.${key}: present in only one reference`);
          continue;
        }
        walk(a[key], b[key], `${path}.${key}`, numeric || (NUMERIC.has(key) ? key : false));
      }
      return;
    }
    if (a !== b) problems.push(`${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  };
  for (const key of ["rank", "repository", "revision"]) {
    if (committed[key] !== fresh[key]) problems.push(`${key} differs`);
  }
  walk(committed.artifactHashes ?? committed.checkpointHashes, fresh.artifactHashes ?? fresh.checkpointHashes, "artifactHashes", false);
  walk(committed.cases, fresh.cases, "cases", false);
  if ("cancellationCase" in committed) walk(committed.cancellationCase, fresh.cancellationCase, "cancellationCase", false);
  return { passed: problems.length === 0, tolerance, probabilityTolerance, numericComparisons: numbers, bitIdentical: exact, maxAbsoluteDifference: maxAbs, problems: problems.slice(0, 20), problemCount: problems.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [committedPath, freshPath, sanitizedOut] = process.argv.slice(2);
  const committed = JSON.parse(readFileSync(committedPath, "utf8"));
  const fresh = sanitizeLike(committed, JSON.parse(readFileSync(freshPath, "utf8")));
  if (sanitizedOut) writeFileSync(sanitizedOut, `${JSON.stringify(fresh, null, 2)}\n`);
  const verdict = { committed: committedPath, rank: committed.rank, repository: committed.repository, revision: committed.revision, format: committed.format ?? "complete", ...compareReferences(committed, fresh) };
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.passed ? 0 : 1);
}
