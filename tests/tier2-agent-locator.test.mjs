// SPDX-License-Identifier: Apache-2.0
// Pure-CPU CI tests for Tier 2 out-of-tree SQLite WAL + FTS5 + Tree-sitter agent locator (#3329).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { scanRankerSourceForBenchmarkLookup } from "../packages/shared/src/anti-goodhart-retrieval.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TIER1_DIR = join(REPO_ROOT, "packages/desktop/native/orvlet-engine/rust/orvlet-fim-retriever");
const TIER2_DIR = join(REPO_ROOT, "packages/desktop/native/orvlet-engine/rust/orvlet-agent-locator");

function resolveTier2Binary() {
  const releaseBin = join(TIER2_DIR, "target/release/orvlet-agent-locator");
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(TIER2_DIR, "target/debug/orvlet-agent-locator");
  if (existsSync(debugBin)) return debugBin;
  execFileSync("cargo", ["build", "--release", "--jobs", "4"], {
    cwd: TIER2_DIR,
    stdio: "inherit",
  });
  return releaseBin;
}

function runLocator(binPath, cmd, payload) {
  const out = execFileSync(binPath, [cmd], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out);
}

test("Wave 5C Anti-Goodhart scanner reports zero benchmark-lookup findings across all Tier 1 & Tier 2 Rust sources", () => {
  for (const dir of [TIER1_DIR, TIER2_DIR]) {
    for (const file of readdirSync(join(dir, "src")).filter((f) => f.endsWith(".rs"))) {
      const fullPath = join(dir, "src", file);
      const findings = scanRankerSourceForBenchmarkLookup(readFileSync(fullPath, "utf8"), fullPath);
      assert.deepEqual(findings, [], `Unexpected Anti-Goodhart finding in ${fullPath}`);
    }
  }
});

test("Out-of-tree enforcement, multi-hop graph lift, and <50 ms p95 latency on 200-file repo", () => {
  const binPath = resolveTier2Binary();
  const scratch = mkdtempSync(join(tmpdir(), "orvlet-tier2-"));
  try {
    const repo = join(scratch, "repo");
    const dbDir = join(scratch, "out-of-tree-cache");
    mkdirSync(join(repo, "src"), { recursive: true });

    // Generate a realistic 200-file polyglot repo with explicit multi-hop call/import chains
    writeFileSync(
      join(repo, "src/checkout_controller.py"),
      "from src.ledger_kernel import apply_proration_rounding\ndef finalize_checkout_order(cart):\n    return apply_proration_rounding(cart)\n",
    );
    writeFileSync(
      join(repo, "src/ledger_kernel.py"),
      "def apply_proration_rounding(entries):\n    return [round(v, 2) for v in entries]\n",
    );
    for (let i = 0; i < 66; i++) {
      writeFileSync(
        join(repo, `src/service_${i}.py`),
        `def handle_service_${i}(payload):\n    return payload\n`,
      );
      writeFileSync(
        join(repo, `src/model_${i}.ts`),
        `export interface Record${i} { id: number; }\nexport function normalizeRecord${i}(r: Record${i}) { return r; }\n`,
      );
      writeFileSync(
        join(repo, `src/worker_${i}.rs`),
        `pub struct Worker${i};\nimpl Worker${i} { pub fn step_${i}(&self) -> usize { ${i} } }\n`,
      );
    }

    // 1. In-repo db_path MUST fail closed (zero repo-local index poisoning)
    let poisonedFailed = false;
    try {
      execFileSync(binPath, ["index"], {
        input: JSON.stringify({
          repo_root: repo,
          db_path: join(repo, ".codegraph/bad.sqlite"),
        }),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      poisonedFailed = String(err.stderr || "").includes("repo_local_index_poisoning_refused");
    }
    assert.equal(poisonedFailed, true, "expected fail-closed refusal for in-repo db_path");
    assert.equal(existsSync(join(repo, ".codegraph")), false);

    // 2. Out-of-tree indexing succeeds with 200 files
    const dbPath = join(dbDir, "tier2.sqlite");
    const stats = runLocator(binPath, "index", { repo_root: repo, db_path: dbPath });
    assert.equal(stats.files_total, 200);
    assert.equal(stats.files_indexed, 200);
    assert.equal(readdirSync(repo).length, 1); // only `src`

    // 3. HybridGraph lifts multi-hop callee `src/ledger_kernel.py` missed by BM25+symbol baseline
    const query = "finalize_checkout_order decimal bug";
    const baseline = runLocator(binPath, "locate", {
      db_path: dbPath,
      query,
      limit: 5,
      mode: "bm25_symbol_baseline",
    });
    const hybrid = runLocator(binPath, "locate", {
      db_path: dbPath,
      query,
      limit: 5,
      mode: "hybrid_graph",
    });
    assert.equal(
      baseline.hits.some((h) => h.path === "src/ledger_kernel.py"),
      false,
      "baseline should not reach unmentioned callee without graph edges",
    );
    assert.equal(
      hybrid.hits.some((h) => h.path === "src/ledger_kernel.py" && h.graph_score > 0),
      true,
      "hybrid_graph must surface connected callee via import+call edge",
    );

    // 4. Warm localization latency across 100 iterations strictly < 50 ms p95
    const bench = runLocator(binPath, "bench", {
      db_path: dbPath,
      query,
      limit: 10,
      mode: "hybrid_graph",
      warm_iterations: 100,
    });
    assert.ok(
      bench.warm_p95_ms < 50.0,
      `expected warm_p95_ms < 50 ms, got ${bench.warm_p95_ms} ms (p50=${bench.warm_p50_ms} ms)`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
