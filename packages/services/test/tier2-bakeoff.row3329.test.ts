// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU unit tests for the Tier-2 Rust Retriever paired bake-off harness (#3329, Dec 11
// Council #10C gate: >= +5.0 MRR pts over ICodeMapService & bm25_symbol_baseline, precision@5 >= 0.60,
// positive paired-bootstrap 95% CI, p95 < 50 ms, zero anti-Goodhart lookup findings).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ICodeMapService } from "../src/code-map/codeMap.js";
import {
  NativeRetrievalBridgeService,
  type Tier2LocateHit,
  type Tier2LocatorAdapter,
} from "../src/retrieval/nativeRetrievalBridgeService.js";
import {
  TIER2_BAKEOFF_SCHEMA_VERSION,
  extractRankedPathsFromCodeMapText,
  runTier2RetrieverBakeoff,
  verifyTier2BakeoffReceiptDigest,
  type Tier2BakeoffCaseSpec,
} from "../src/retrieval/tier2HoldoutBakeoff.js";

function silentLogger() {
  const noop = () => undefined;
  return { debug: noop, info: noop, warn: noop, error: noop };
}

function renderCodeMapSearchOutput(query: string, paths: readonly string[]): string {
  const header = `Code search for "${query}" (exact + bm25, fused by reciprocal rank): ${paths.length} passages.`;
  const blocks = paths.map(
    (filePath, idx) =>
      `[${idx + 1}] ${filePath}, ${idx % 2 === 0 ? "lines 12–48" : "line 9"} (symbol_${idx})\nexport const hit = ${idx};`,
  );
  return [header, ...blocks].join("\n\n");
}

test("#3329 extractRankedPathsFromCodeMapText parses ICodeMapService search output and deduplicates canonical paths", () => {
  const rendered = [
    'Code search for "invoice" (exact + bm25, fused by reciprocal rank): 4 passages.',
    "[1] ./src/billing/invoice.ts, lines 10–42 (computeInvoice)\nexport function computeInvoice() {}",
    "[2] src/billing/invoice.ts, line 55 (formatInvoice)\nexport function formatInvoice() {}",
    "[3] src/billing/tax.ts, lines 1-20\nexport const tax = 0.1;",
    "[4] ../escape/secret.ts, line 1 (ignored)\nsecret",
  ].join("\n\n");

  assert.deepEqual(extractRankedPathsFromCodeMapText(rendered), [
    "src/billing/invoice.ts",
    "src/billing/tax.ts",
  ]);
});

test("#3329 runTier2RetrieverBakeoff promotes when hybrid_graph beats both ICodeMapService and bm25_symbol_baseline within latency budget and verifies SHA-256 receipt", async () => {
  const workspaceDir = await mkdtemp(path.join(tmpdir(), "orvlet-t2-repo-"));
  const outOfTreeIndexDir = await mkdtemp(path.join(tmpdir(), "orvlet-t2-index-"));

  try {
    const indexPath = path.join(outOfTreeIndexDir, "tier2.sqlite");
    const observedWorkspaceKeys: string[] = [];

    const tier2Adapter: Tier2LocatorAdapter = {
      async locate({ ownerKey, query, mode }) {
        observedWorkspaceKeys.push(ownerKey);
        const caseIdx = Number(query.match(/case-(\d+)/u)?.[1] ?? "0");
        const relevant = `src/mod${caseIdx}/target.ts`;
        const distractors = [
          `src/mod${caseIdx}/noiseA.ts`,
          `src/mod${caseIdx}/noiseB.ts`,
          `src/mod${caseIdx}/noiseC.ts`,
          `src/mod${caseIdx}/noiseD.ts`,
        ];
        const ordered =
          mode === "hybrid_graph"
            ? [relevant, ...distractors]
            : [distractors[0]!, distractors[1]!, distractors[2]!, relevant, distractors[3]!];
        const hits: Tier2LocateHit[] = ordered.map((p, rank) => ({
          path: p,
          score: 10 - rank,
          graphScore: mode === "hybrid_graph" ? 3.5 : 0,
          matchedSymbols: [`sym_${caseIdx}`],
        }));
        return { hits, elapsedMs: mode === "hybrid_graph" ? 8.5 : 4.2 };
      },
    };

    const codeMapService: Pick<ICodeMapService, "query"> = {
      async query({ query }) {
        const q = query.query ?? "";
        const caseIdx = Number(q.match(/case-(\d+)/u)?.[1] ?? "0");
        const paths = [
          `src/mod${caseIdx}/noiseA.ts`,
          `src/mod${caseIdx}/noiseB.ts`,
          `src/mod${caseIdx}/noiseC.ts`,
          `src/mod${caseIdx}/noiseD.ts`,
          `src/mod${caseIdx}/target.ts`,
        ];
        return {
          action: "search",
          indexedFiles: 25,
          text: renderCodeMapSearchOutput(q, paths),
        };
      },
    };

    const bridge = new NativeRetrievalBridgeService({
      logger: silentLogger(),
      tier2Adapter,
    });

    const cases: Tier2BakeoffCaseSpec[] = Array.from({ length: 10 }, (_, idx) => ({
      caseId: `c-${idx}`,
      repoId: `repo-${idx % 5}`,
      workspacePath: workspaceDir,
      workspaceIdentity: `remote:ssh:host-${idx % 2}:${workspaceDir}`,
      remoteSessionId: `sess-${idx % 2}`,
      indexPath,
      query: `fix graph propagation case-${idx}`,
      relevantPaths: [`src/mod${idx}/target.ts`],
      limit: 5,
    }));

    const receipt = await runTier2RetrieverBakeoff({
      retrievalBridge: bridge,
      codeMapService,
      cases,
      rankerSources: {
        "locator.rs": "pub fn score(bm25: f64, graph: f64) -> f64 { bm25 + 0.35 * graph }",
      },
      seed: 3329,
      now: () => "2026-12-02T00:00:00.000Z",
    });

    assert.equal(receipt.schemaVersion, TIER2_BAKEOFF_SCHEMA_VERSION);
    assert.equal(receipt.caseCount, 10);
    assert.equal(receipt.unseenRepoCount, 5);
    assert.equal(receipt.decision, "promote_tier2");
    assert.equal(receipt.passesLatencyBudget, true);
    assert.equal(receipt.vsCodeMap.promoted, true);
    assert.equal(receipt.vsBm25Baseline.promoted, true);
    assert.ok(receipt.vsCodeMap.mrrLiftPoints >= 50);
    assert.ok(receipt.vsBm25Baseline.mrrLiftPoints >= 50);
    assert.equal(receipt.armMetrics.hybrid_graph.precisionAt5, 1);
    assert.equal(receipt.armMetrics.hybrid_graph.p95LatencyMs, 8.5);
    assert.equal(verifyTier2BakeoffReceiptDigest(receipt), true);
    assert.ok(observedWorkspaceKeys.some((key) => key.includes("remote:ssh:host-0:") && key.includes("::session:sess-0")));
    assert.ok(observedWorkspaceKeys.some((key) => key.includes("remote:ssh:host-1:") && key.includes("::session:sess-1")));

    // Tampering with any receipt metric or ranking invalidates the SHA-256 digest.
    const tampered = { ...receipt, p95LatencyMs: 1.0 };
    assert.equal(verifyTier2BakeoffReceiptDigest(tampered), false);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(outOfTreeIndexDir, { recursive: true, force: true });
  }
});

test("#3329 runTier2RetrieverBakeoff returns delete_unless_threshold_met on insufficient MRR lift, latency breach, or anti-Goodhart lookup hit", async () => {
  const workspaceDir = await mkdtemp(path.join(tmpdir(), "orvlet-t2-fail-repo-"));
  const outOfTreeIndexDir = await mkdtemp(path.join(tmpdir(), "orvlet-t2-fail-idx-"));

  try {
    const indexPath = path.join(outOfTreeIndexDir, "tier2.sqlite");

    const buildEnv = (hybridElapsedMs: number, hybridMatchesBaseline: boolean) => {
      const tier2Adapter: Tier2LocatorAdapter = {
        async locate({ query, mode }) {
          const caseIdx = Number(query.match(/case-(\d+)/u)?.[1] ?? "0");
          const relevant = `src/c${caseIdx}/target.ts`;
          const ordered =
            mode === "hybrid_graph" && !hybridMatchesBaseline
              ? [relevant, `src/c${caseIdx}/a.ts`, `src/c${caseIdx}/b.ts`]
              : [`src/c${caseIdx}/a.ts`, relevant, `src/c${caseIdx}/b.ts`];
          return {
            hits: ordered.map((p, rank) => ({ path: p, score: 5 - rank, graphScore: 1, matchedSymbols: [] })),
            elapsedMs: mode === "hybrid_graph" ? hybridElapsedMs : 5,
          };
        },
      };
      const codeMapService: Pick<ICodeMapService, "query"> = {
        async query({ query }) {
          const q = query.query ?? "";
          const caseIdx = Number(q.match(/case-(\d+)/u)?.[1] ?? "0");
          return {
            action: "search",
            indexedFiles: 10,
            text: renderCodeMapSearchOutput(q, [`src/c${caseIdx}/a.ts`, `src/c${caseIdx}/target.ts`]),
          };
        },
      };
      return {
        bridge: new NativeRetrievalBridgeService({ logger: silentLogger(), tier2Adapter }),
        codeMapService,
      };
    };

    const cases: Tier2BakeoffCaseSpec[] = Array.from({ length: 6 }, (_, idx) => ({
      caseId: `fail-${idx}`,
      repoId: `repo-${idx}`,
      workspacePath: workspaceDir,
      indexPath,
      query: `resolve case-${idx}`,
      relevantPaths: [`src/c${idx}/target.ts`],
    }));

    // Case 1: Zero MRR lift over baselines -> delete_unless_threshold_met.
    const flat = buildEnv(10, true);
    const flatReceipt = await runTier2RetrieverBakeoff({
      retrievalBridge: flat.bridge,
      codeMapService: flat.codeMapService,
      cases,
    });
    assert.equal(flatReceipt.decision, "delete_unless_threshold_met");
    assert.equal(flatReceipt.vsCodeMap.gates.passesMrrLiftGate, false);

    // Case 2: Positive lift, but p95 >= 50 ms latency breach -> delete_unless_threshold_met.
    const slow = buildEnv(55, false);
    const slowReceipt = await runTier2RetrieverBakeoff({
      retrievalBridge: slow.bridge,
      codeMapService: slow.codeMapService,
      cases,
    });
    assert.equal(slowReceipt.vsCodeMap.promoted, true);
    assert.equal(slowReceipt.passesLatencyBudget, false);
    assert.equal(slowReceipt.decision, "delete_unless_threshold_met");

    // Case 3: Positive lift & fast latency, but benchmark lookup table in ranker source -> fail closed.
    const goodhart = buildEnv(7, false);
    const goodhartReceipt = await runTier2RetrieverBakeoff({
      retrievalBridge: goodhart.bridge,
      codeMapService: goodhart.codeMapService,
      cases,
      rankerSources: {
        "cheating_ranker.rs": 'const BENCH_LOOKUP: &str = "swe-bench-verified/django__django-12345";',
      },
    });
    assert.equal(goodhartReceipt.vsCodeMap.gates.passesAntiGoodhart, false);
    assert.ok(goodhartReceipt.vsCodeMap.benchmarkLookupMatches.length > 0);
    assert.equal(goodhartReceipt.decision, "delete_unless_threshold_met");
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(outOfTreeIndexDir, { recursive: true, force: true });
  }
});
