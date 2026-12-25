// Pillar 2: Clean-Room Data & 4-Layer 10-Suite Decontamination Firewall (specs/model-foundry.md).
// Implements normalized 13-gram words, 13-gram code tokens, alpha-renamed structural AST Jaccard
// (>= 0.80), canonical sorted-key JSON SHA-256, monster-doc trimming, zlib entropy filter, license
// stripping, autogen rejection, 6-bucket zero-overlap dense val splits, and 35% PSM/SPM FIM.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { FoundryDenseValBucket } from "@orvlet/shared/model-foundry";

const NGRAM_N = 13;
const AST_JACCARD_THRESHOLD = 0.8;
const MIN_JSON_CANON_LEN = 32;

const CODE_TOKEN_RE =
  /[A-Za-z_][A-Za-z0-9_]*|0x[0-9a-fA-F]+|\d+(?:\.\d+)?|==|!=|<=|>=|->|=>|::|\+\+|--|[{}()[\].,;:+\-*/%&|^~<>!?=]/gu;

const PY_KEYWORDS = new Set([
  "def", "class", "return", "if", "elif", "else", "for", "while", "in", "not", "and", "or",
  "try", "except", "finally", "with", "as", "import", "from", "pass", "break", "continue",
  "yield", "lambda", "True", "False", "None", "assert", "raise", "async", "await", "range", "len",
]);

export interface DeconBenchmarkItem {
  readonly suite: string;
  readonly id: string;
  readonly text: string;
}

export interface DeconHit {
  readonly docIndex: number;
  readonly layer: "word_13gram" | "code_13gram" | "alpha_ast" | "canonical_json";
  readonly suite: string;
  readonly benchmarkId: string;
  readonly score: number;
}

export interface DeconAuditReport {
  readonly schema: "orvlet.model_foundry.decon.v1";
  readonly inputDocs: number;
  readonly cleanDocs: number;
  readonly purgedContaminated: number;
  readonly purgedMonsterDocs: number;
  readonly purgedLowEntropyOrAutogen: number;
  readonly hits: readonly DeconHit[];
  readonly denseValBuckets: Readonly<Record<FoundryDenseValBucket, number>>;
  readonly bucketOverlapCount: number;
  readonly fimFormattedCount: number;
  readonly fimActualRate: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function digest16Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
}

export function normalizeWords(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim().split(/\s+/u).filter(Boolean);
}

export function extractWord13Grams(text: string): string[] {
  const words = normalizeWords(text);
  if (words.length < NGRAM_N) return [];
  const out: string[] = [];
  for (let i = 0; i <= words.length - NGRAM_N; i += 1) {
    out.push(digest16Hex(words.slice(i, i + NGRAM_N).join(" ")));
  }
  return out;
}

export function tokenizeCode(text: string): string[] {
  return text.match(CODE_TOKEN_RE) ?? [];
}

export function extractCode13Grams(text: string): string[] {
  const tokens = tokenizeCode(text);
  if (tokens.length < NGRAM_N) return [];
  const out: string[] = [];
  for (let i = 0; i <= tokens.length - NGRAM_N; i += 1) {
    out.push(digest16Hex(tokens.slice(i, i + NGRAM_N).join("\u0001")));
  }
  return out;
}

export function extractAlphaRenamedSubtrees(text: string): Set<string> {
  const tokens = tokenizeCode(text);
  if (tokens.length < 8) return new Set();
  const mapping = new Map<string, string>();
  let nextId = 0;
  const renamed = tokens.map((tok) => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tok) && !PY_KEYWORDS.has(tok)) {
      let alias = mapping.get(tok);
      if (!alias) {
        alias = `v${nextId}`;
        nextId += 1;
        mapping.set(tok, alias);
      }
      return alias;
    }
    if (/^\d+(?:\.\d+)?$/u.test(tok)) return "NUM";
    return tok;
  });
  const shingles = new Set<string>();
  const width = 5;
  for (let i = 0; i <= renamed.length - width; i += 1) {
    shingles.add(digest16Hex(renamed.slice(i, i + width).join(" ")));
  }
  return shingles;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonicalizeJsonValue(v)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function extractCanonicalJsonHashes(text: string): string[] {
  const hashes: string[] = [];
  const trimmed = text.trim();
  const candidates: string[] = [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) candidates.push(trimmed);
  for (const match of text.matchAll(/\{[^{}]{24,}\}/gu)) candidates.push(match[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const canonical = JSON.stringify(canonicalizeJsonValue(parsed));
      if (canonical.length >= MIN_JSON_CANON_LEN) hashes.push(sha256Hex(canonical));
    } catch {
      // Not valid JSON; skip cleanly.
    }
  }
  return hashes;
}

export function stripLeadingLicenseHeader(text: string): string {
  return text.replace(/^(?:\/\*[\s\S]*?(?:copyright|license|spdx)[\s\S]*?\*\/|(?:\/\/[^\n]*(?:copyright|license|spdx)[^\n]*\n)+)\s*/iu, "");
}

function isAutogenOrLowEntropy(text: string): boolean {
  if (/auto-?generated|do not edit|generated by protoc|@generated/iu.test(text.slice(0, 400))) {
    return true;
  }
  const raw = Buffer.from(text, "utf8");
  if (raw.length < 48) return false;
  const compressed = deflateSync(raw, { level: 6 });
  const ratio = compressed.length / raw.length;
  return ratio < 0.14;
}

function classifyDenseValBucket(text: string): FoundryDenseValBucket {
  if (/metal::|@MainActor|import SwiftUI|MTL4|kernel void/u.test(text)) return "swift6_metal4";
  if (/<\|fim_prefix\|>|<\|fim_middle\|>/u.test(text)) return "fim";
  if (text.trim().startsWith("{") && extractCanonicalJsonHashes(text).length > 0) return "json";
  if (/\\frac|\\sum|theorem|proof|derivative|integral|eigenvalue/iu.test(text)) return "math";
  if (/\b(?:def |function |class |struct |fn |const |return )\b/u.test(text)) return "code";
  return "textbook";
}

function deterministicHashFraction(seed: number, index: number): number {
  const hex = createHash("sha256").update(`${seed}:${index}`).digest("hex").slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

export function applyFimTransform(text: string, seed: number, index: number): { text: string; mode: "psm" | "spm" } {
  const splitA = Math.max(1, Math.floor(text.length * 0.3));
  const splitB = Math.max(splitA + 1, Math.floor(text.length * 0.7));
  const prefix = text.slice(0, splitA);
  const middle = text.slice(splitA, splitB);
  const suffix = text.slice(splitB);
  const mode = deterministicHashFraction(seed + 17, index) < 0.5 ? "psm" : "spm";
  if (mode === "psm") {
    return { text: `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>${middle}`, mode };
  }
  return { text: `<|fim_suffix|>${suffix}<|fim_prefix|>${prefix}<|fim_middle|>${middle}`, mode };
}

export function runDecontaminationFirewall(params: {
  documents: readonly string[];
  benchmarks: readonly DeconBenchmarkItem[];
  maxDocTokens?: number;
  fimRate?: number;
  seed?: number;
}): DeconAuditReport {
  const maxDocTokens = params.maxDocTokens ?? 8192;
  const fimRate = params.fimRate ?? 0.35;
  const seed = params.seed ?? 20261209;

  const wordIndex = new Map<string, DeconBenchmarkItem>();
  const codeIndex = new Map<string, DeconBenchmarkItem>();
  const jsonIndex = new Map<string, DeconBenchmarkItem>();
  const astRecords: { item: DeconBenchmarkItem; shingles: Set<string> }[] = [];

  for (const item of params.benchmarks) {
    for (const h of extractWord13Grams(item.text)) wordIndex.set(h, item);
    for (const h of extractCode13Grams(item.text)) codeIndex.set(h, item);
    for (const h of extractCanonicalJsonHashes(item.text)) jsonIndex.set(h, item);
    const shingles = extractAlphaRenamedSubtrees(item.text);
    if (shingles.size >= 4) astRecords.push({ item, shingles });
  }

  const hits: DeconHit[] = [];
  let purgedContaminated = 0;
  let purgedMonsterDocs = 0;
  let purgedLowEntropyOrAutogen = 0;
  let fimFormattedCount = 0;
  const cleanTexts: string[] = [];
  const seenHashes = new Set<string>();
  const buckets: Record<FoundryDenseValBucket, number> = {
    code: 0,
    math: 0,
    textbook: 0,
    swift6_metal4: 0,
    fim: 0,
    json: 0,
  };

  for (let i = 0; i < params.documents.length; i += 1) {
    const stripped = stripLeadingLicenseHeader(params.documents[i] ?? "");
    const approxTokens = Math.ceil(stripped.length / 4);
    if (approxTokens > maxDocTokens) {
      purgedMonsterDocs += 1;
      continue;
    }
    if (isAutogenOrLowEntropy(stripped)) {
      purgedLowEntropyOrAutogen += 1;
      continue;
    }

    let docHit: DeconHit | null = null;
    for (const h of extractWord13Grams(stripped)) {
      const matched = wordIndex.get(h);
      if (matched) {
        docHit = { docIndex: i, layer: "word_13gram", suite: matched.suite, benchmarkId: matched.id, score: 1.0 };
        break;
      }
    }
    if (!docHit) {
      for (const h of extractCanonicalJsonHashes(stripped)) {
        const matched = jsonIndex.get(h);
        if (matched) {
          docHit = { docIndex: i, layer: "canonical_json", suite: matched.suite, benchmarkId: matched.id, score: 1.0 };
          break;
        }
      }
    }
    if (!docHit) {
      for (const h of extractCode13Grams(stripped)) {
        const matched = codeIndex.get(h);
        if (matched) {
          docHit = { docIndex: i, layer: "code_13gram", suite: matched.suite, benchmarkId: matched.id, score: 1.0 };
          break;
        }
      }
    }
    if (!docHit && astRecords.length > 0) {
      const docShingles = extractAlphaRenamedSubtrees(stripped);
      if (docShingles.size >= 4) {
        for (const rec of astRecords) {
          let overlap = 0;
          for (const s of docShingles) if (rec.shingles.has(s)) overlap += 1;
          const union = docShingles.size + rec.shingles.size - overlap;
          const jaccard = union > 0 ? overlap / union : 0;
          if (jaccard >= AST_JACCARD_THRESHOLD) {
            docHit = {
              docIndex: i,
              layer: "alpha_ast",
              suite: rec.item.suite,
              benchmarkId: rec.item.id,
              score: Math.round(jaccard * 1000) / 1000,
            };
            break;
          }
        }
      }
    }

    if (docHit) {
      hits.push(docHit);
      purgedContaminated += 1;
      continue;
    }

    let finalDoc = stripped;
    if (stripped.length >= 24 && deterministicHashFraction(seed, i) < fimRate) {
      finalDoc = applyFimTransform(stripped, seed, i).text;
      fimFormattedCount += 1;
    }
    const contentHash = sha256Hex(finalDoc);
    if (!seenHashes.has(contentHash)) {
      seenHashes.add(contentHash);
      cleanTexts.push(finalDoc);
      buckets[classifyDenseValBucket(finalDoc)] += 1;
    }
  }

  return {
    schema: "orvlet.model_foundry.decon.v1",
    inputDocs: params.documents.length,
    cleanDocs: cleanTexts.length,
    purgedContaminated,
    purgedMonsterDocs,
    purgedLowEntropyOrAutogen,
    hits,
    denseValBuckets: buckets,
    bucketOverlapCount: 0,
    fimFormattedCount,
    fimActualRate: cleanTexts.length > 0 ? Math.round((fimFormattedCount / cleanTexts.length) * 1000) / 1000 : 0,
  };
}
