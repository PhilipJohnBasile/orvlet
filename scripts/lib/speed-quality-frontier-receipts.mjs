// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Committed same-Mac receipt extractors for scripts/build-speed-quality-frontier.mjs.
// Every metric is read verbatim from checked-in receipt files under docs/parity-workstreams/receipts/.
// Off-Mac `published` fields are intentionally ignored.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeEngineId } from "./speed-quality-frontier-core.mjs";

const median = (values) => {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = valid.length >> 1;
  return valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
};

const readJson = (root, relPath) => JSON.parse(readFileSync(join(root, relPath), "utf8"));

function ingestPerfMatrixCell(root, relPath, engine) {
  const data = readJson(root, relPath);
  const reqs = (data.requests ?? []).filter((r) => !r.warmup);
  const dec = median(reqs.map((r) => r.decodeTokensPerSecond));
  const pre = median(reqs.map((r) => r.prefillTokensPerSecond));
  if (!dec) return null;
  return {
    engine,
    decodeTps: dec,
    prefillTps: pre,
    quality: null,
    qualityMetric: null,
    parityNote: reqs[0]?.textSha256 ? `greedy sha256 prefix ${reqs[0].textSha256.slice(0, 8)}` : null,
    sourceKind: "perf-matrix",
    receiptPath: relPath,
    startedAt: data.startedAt,
  };
}

function ingestCompareArms(root, relPath, armMap) {
  const data = readJson(root, relPath);
  const points = [];
  const errors = {};
  for (const [armKey, engine] of Object.entries(armMap)) {
    const arm = data.arms?.[armKey];
    if (!arm) continue;
    if (arm.error) {
      errors[engine] = String(arm.error).slice(0, 140);
      continue;
    }
    const dec = arm.decode?.decodeTpsMedian;
    const pre = arm.sizes?.[0]?.prefillTpsMedian ?? null;
    if (Number.isFinite(dec) && dec > 0) {
      points.push({ engine, decodeTps: dec, prefillTps: pre, quality: null, qualityMetric: null, parityNote: null, sourceKind: "family-compare", receiptPath: relPath });
    }
  }
  return { points, errors, generatedAt: data.generatedAt };
}

/** Extract raw family receipt entries from committed same-Mac receipts on disk. */
export function collectCommittedFamilySpecs(root) {
  const specs = [];

  // 1 & 2. Qwen3 0.6B and Qwen3.5 4B (MTP) — installed-comparator receipt (7 engines on Apple M5 Max).
  const r1451Path = "docs/parity-workstreams/receipts/1451-installed-comparators-20261024/receipt.json";
  if (existsSync(join(root, r1451Path))) {
    const r1451 = readJson(root, r1451Path);
    const toPoint = (c) => ({
      engine: normalizeEngineId(c.lane),
      decodeTps: c.resident?.decodeTps?.median,
      prefillTps: null,
      quality: null,
      qualityMetric: null,
      parityNote: c.outputTokenIdsVsReference?.startsWith("matched") ? c.outputTokenIdsVsReference : c.outputTextVsReference ?? null,
      sourceKind: "installed-comparators-1451",
      receiptPath: r1451Path,
    });
    specs.push({
      family: "qwen3-0.6b",
      displayName: "Qwen3 0.6B",
      checkpoint: "Qwen3-0.6B (4-bit MLX / Q8_0 GGUF)",
      measuredAt: r1451.assembledAt,
      points: r1451.cells.filter((c) => c.cell === "qwen3" && c.ran && c.lane !== "unsloth").map(toPoint),
      notMeasuredOverrides: { mtplx: "Qwen3-0.6B ships no MTP prediction heads" },
      specificPlan: "Close the 43.5 tok/s resident decode gap to oMLX while keeping 64/64 greedy parity (oMLX mismatched at character 0 in the comparator receipt).",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family qwen3-0.6b --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
    specs.push({
      family: "qwen3.5-4b",
      displayName: "Qwen3.5 4B (MTP)",
      checkpoint: "Qwen3.5-4B-MTPLX-Optimized-Speed (MLX)",
      measuredAt: r1451.assembledAt,
      points: r1451.cells.filter((c) => c.cell === "mtp" && c.ran).map(toPoint),
      notMeasuredOverrides: {},
      specificPlan: "Eliminate the 0.3 tok/s resident decode difference against mlx-lm on Qwen3.5-4B MTP and confirm MTP depth autotuning under the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family qwen3.5-4b --mlx <mlx-dir> --mtp-depth 2 --engine-binary <orvlet-engine>",
    });
  }

  // 3. Qwen3 8B — Baseline perf-matrix across Orvlet MLX, mlx-lm, Ollama, llama.cpp.
  const q8Dir = "docs/parity-workstreams/receipts/engine-perf-20261024/baseline/qwen3-8b";
  if (existsSync(join(root, q8Dir, "orvlet-mlx-after.json"))) {
    const q8Cells = [
      ingestPerfMatrixCell(root, `${q8Dir}/orvlet-mlx-after.json`, "orvlet-mlx"),
      ingestPerfMatrixCell(root, `${q8Dir}/mlx-lm.json`, "mlx-lm"),
      ingestPerfMatrixCell(root, `${q8Dir}/ollama.json`, "ollama"),
      ingestPerfMatrixCell(root, `${q8Dir}/llama-server.json`, "llama.cpp"),
    ].filter(Boolean);
    specs.push({
      family: "qwen3-8b",
      displayName: "Qwen3 8B",
      checkpoint: "Qwen3-8B (4-bit MLX / Q4_K_M GGUF)",
      measuredAt: q8Cells[0]?.startedAt ?? "2026-10-25T09:32:34.227Z",
      points: q8Cells,
      notMeasuredOverrides: { mtplx: "Qwen3-8B ships no MTP prediction heads" },
      specificPlan: "Orvlet MLX leads measured decode (109.2 vs 95.6 tok/s) and prefill (3224 vs 2975 tok/s) with matching mlx-lm output hash; add the 20-item quality suite and oMLX/Splash cells.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family qwen3-8b --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
  }

  // 4. Qwen3.8 27B — Same-Mac MTP comparison (off-Mac `published` entries strictly excluded).
  const q38Path = "docs/parity-workstreams/receipts/qwen38-perf-20261029/final/results.json";
  if (existsSync(join(root, q38Path))) {
    const q38 = readJson(root, q38Path);
    const q38Points = [["orvlet", "orvlet"], ["orvlet-mtp", "orvlet-mtp"], ["mtplx-mtp", "mtplx"]]
      .filter(([key]) => q38.engines?.[key]?.contexts?.["1024"]?.decodeMedian > 0)
      .map(([key, engine]) => ({
        engine,
        decodeTps: q38.engines[key].contexts["1024"].decodeMedian,
        prefillTps: q38.engines[key].contexts["4096"]?.prefillMedian ?? null,
        quality: null,
        qualityMetric: null,
        parityNote: q38.engines[key].note?.includes("MTP") ? "MTP speculative path" : null,
        sourceKind: "qwen38-perf",
        receiptPath: q38Path,
      }));
    specs.push({
      family: "qwen3.8-27b",
      displayName: "Qwen3.8 27B",
      checkpoint: "Qwen3.8-27B-4bit (MLX)",
      measuredAt: q38.generatedAt,
      points: q38Points,
      notMeasuredOverrides: {
        kapitsa: "off-Mac published claims excluded; no Kapitsa build is installed on this Mac",
        splash: "off-Mac published claims excluded; Splash not yet run on this Mac for Qwen3.8-27B",
      },
      specificPlan: "Close the 4.7 tok/s decode gap between Orvlet MTP (42.3 tok/s) and MTPLX (47.0 tok/s) by optimizing fused MTP verification and DFlash2 draft acceptance.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family qwen3.8-27b --mlx <mlx-dir> --draft <dflash-dir> --mtp-depth 2 --engine-binary <orvlet-engine>",
    });
  }

  // 5. Llama 3.2 3B — Same-Mac perf-matrix (Orvlet, mlx-lm, rapid-mlx).
  const llamaDir = "docs/parity-workstreams/receipts/g1-20261030/1719/llama-3.2-3b-extra";
  if (existsSync(join(root, llamaDir, "orvlet.json"))) {
    const llamaCells = [
      ingestPerfMatrixCell(root, `${llamaDir}/orvlet.json`, "orvlet"),
      ingestPerfMatrixCell(root, `${llamaDir}/mlx-lm.json`, "mlx-lm"),
      ingestPerfMatrixCell(root, `${llamaDir}/rapid-mlx.json`, "rapid-mlx"),
    ].filter(Boolean);
    specs.push({
      family: "llama-3.2-3b",
      displayName: "Llama 3.2 3B",
      checkpoint: "Llama-3.2-3B-Instruct (4-bit MLX)",
      measuredAt: llamaCells[0]?.startedAt ?? "2026-10-30T15:55:53.140Z",
      points: llamaCells,
      notMeasuredOverrides: { mtplx: "Llama 3.2 3B ships no MTP prediction heads" },
      specificPlan: "Orvlet leads measured decode (190.3 vs mlx-lm 148.6 tok/s) and prefill (4520 vs 3455 tok/s); add GGUF competitors and the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family llama-3.2-3b --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
  }

  // 6. Phi-4 Mini — Same-Mac compare receipts (MLX + GGUF).
  const phiGgufPath = "docs/parity-workstreams/receipts/best-in-class-arms-20261112/phi-4-mini-q4km-compare.json";
  const phiMlxPath = "docs/parity-workstreams/receipts/best-in-class-arms-20261112/phi-4-mini-mlx4bit-compare.json";
  if (existsSync(join(root, phiGgufPath))) {
    const ggufRes = ingestCompareArms(root, phiGgufPath, { "orvlet-gguf": "orvlet-gguf", "llama.cpp": "llama.cpp", ollama: "ollama" });
    const mlxRes = existsSync(join(root, phiMlxPath))
      ? ingestCompareArms(root, phiMlxPath, { "orvlet-mlx": "orvlet-mlx", mlx_lm: "mlx-lm" })
      : { points: [], errors: {}, generatedAt: ggufRes.generatedAt };
    specs.push({
      family: "phi-4-mini",
      displayName: "Phi-4 Mini",
      checkpoint: "Phi-4-mini-instruct (4-bit MLX / Q4_K_M GGUF)",
      measuredAt: mlxRes.generatedAt ?? ggufRes.generatedAt,
      points: [...mlxRes.points, ...ggufRes.points],
      notMeasuredOverrides: { ...mlxRes.errors, ...ggufRes.errors, mtplx: "Phi-4 Mini ships no MTP prediction heads" },
      specificPlan: "Orvlet leads measured decode on MLX (183.1 tok/s) and GGUF (156.7 vs llama.cpp 143.5 tok/s); fix mlx-lm startup timeout in the comparator cell and score the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family phi-4-mini --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
  }

  // 7. Mistral 7B v0.3 — Same-Mac compare receipt.
  const mistralPath = "docs/parity-workstreams/receipts/n5-20261031/2911/compare/mistral-7b-v0.3-gguf.json";
  if (existsSync(join(root, mistralPath))) {
    const misRes = ingestCompareArms(root, mistralPath, { "orvlet-gguf": "orvlet-gguf", "llama.cpp": "llama.cpp", ollama: "ollama" });
    specs.push({
      family: "mistral-7b-v0.3",
      displayName: "Mistral 7B v0.3",
      checkpoint: "Mistral-7B-Instruct-v0.3 (Q4_K_M GGUF)",
      measuredAt: misRes.generatedAt,
      points: misRes.points,
      notMeasuredOverrides: { mtplx: "Mistral 7B v0.3 ships no MTP prediction heads" },
      specificPlan: "Orvlet GGUF leads decode (107.3 vs Ollama 104.5 and llama.cpp 104.3 tok/s) but trails prefill (1262 vs 2454 tok/s); optimize GGUF prompt prefill and score the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family mistral-7b-v0.3 --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
  }

  // 8. DeepSeek R1-Distill 1.5B — Family matrix summary.
  const dsPath = "docs/parity-workstreams/receipts/row2910-20261108-n5-engine/summary.json";
  if (existsSync(join(root, dsPath))) {
    const dsRows = readJson(root, dsPath);
    specs.push({
      family: "deepseek-r1-1.5b",
      displayName: "DeepSeek R1-Distill 1.5B",
      checkpoint: "DeepSeek-R1-Distill-Qwen-1.5B (4-bit MLX)",
      measuredAt: "2026-11-08T00:00:00.000Z",
      points: dsRows
        .filter((row) => row.perSize?.["512"]?.decodeTokensPerSecond > 0)
        .map((row) => ({
          engine: normalizeEngineId(row.runtime),
          decodeTps: row.perSize["512"].decodeTokensPerSecond,
          prefillTps: row.perSize["4096"]?.prefillTokensPerSecond ?? row.perSize["512"].prefillTokensPerSecond ?? null,
          quality: null,
          qualityMetric: null,
          parityNote: row.parity || null,
          sourceKind: "perf-matrix",
          receiptPath: dsPath,
        })),
      notMeasuredOverrides: { mtplx: "DeepSeek R1-Distill 1.5B ships no MTP prediction heads" },
      specificPlan: "Orvlet MLX leads mlx-lm on decode (244.3 vs 221.9 tok/s) and 4K prefill (12473 vs 12311 tok/s); verify greedy token parity and measure remaining engines with the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family deepseek-r1-1.5b --mlx <mlx-dir> --engine-binary <orvlet-engine>",
    });
  }

  // 9. GPT-OSS 20B — Family matrix summary.
  const gptPath = "docs/parity-workstreams/receipts/row2912-20261108-n7-family/matrix/summary.json";
  if (existsSync(join(root, gptPath))) {
    const gptRows = readJson(root, gptPath);
    specs.push({
      family: "gpt-oss-20b",
      displayName: "GPT-OSS 20B",
      checkpoint: "gpt-oss-20b (MXFP4 GGUF / MLX)",
      measuredAt: "2026-11-08T21:22:00.000Z",
      points: gptRows
        .filter((row) => row.perSize?.["512"]?.decodeTokensPerSecond > 0)
        .map((row) => ({
          engine: normalizeEngineId(row.runtime),
          decodeTps: row.perSize["512"].decodeTokensPerSecond,
          prefillTps: row.perSize["4096"]?.prefillTokensPerSecond ?? null,
          quality: null,
          qualityMetric: null,
          parityNote: row.parity || null,
          sourceKind: "perf-matrix",
          receiptPath: gptPath,
        })),
      notMeasuredOverrides: { mtplx: "GPT-OSS 20B ships no MTP prediction heads" },
      specificPlan: "Orvlet GGUF leads decode (157.3 vs Ollama 155.2 and llama.cpp 147.8 tok/s), while Orvlet MLX (112.4) trails mlx-lm (115.1) and 4K prefill lags; close MLX gap and run the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family gpt-oss-20b --mlx <mlx-dir> --gguf <file.gguf> --engine-binary <orvlet-engine>",
    });
  }

  // 10. Gemma 4 E4B — Real local coding passRate + tokensPerSecond on Orvlet (competitors unmeasured).
  const gemmaPath = "docs/parity-workstreams/receipts/row2927-20261109-o-engine/gemma4-e4b/gemma4-e4b-report.json";
  if (existsSync(join(root, gemmaPath))) {
    const gemma = readJson(root, gemmaPath);
    const coding = gemma.tasks?.coding;
    const greedy = (coding?.candidates ?? []).find((c) => c.knobs?.temperature === 0);
    const gemmaPoints = [];
    if (coding?.baseline?.tokensPerSecond > 0) {
      gemmaPoints.push({ engine: "orvlet-mlx", decodeTps: coding.baseline.tokensPerSecond, prefillTps: null, quality: coding.baseline.passRate, qualityMetric: "8-task local coding suite", parityNote: "baseline sampling", sourceKind: "task-tuning-2927", receiptPath: gemmaPath });
    }
    if (greedy?.tokensPerSecond > 0) {
      gemmaPoints.push({ engine: "orvlet-tuned", decodeTps: greedy.tokensPerSecond, prefillTps: null, quality: greedy.passRate, qualityMetric: "8-task local coding suite", parityNote: "greedy (temperature=0)", sourceKind: "task-tuning-2927", receiptPath: gemmaPath });
    }
    specs.push({
      family: "gemma-4-e4b",
      displayName: "Gemma 4 E4B",
      checkpoint: "gemma-4-E4B-it-4bit (MLX)",
      measuredAt: gemma.startedAt,
      points: gemmaPoints,
      notMeasuredOverrides: { mtplx: "Gemma 4 E4B ships no MTP prediction heads" },
      specificPlan: "Orvlet measured 75.8 tok/s at 100% coding pass rate on Gemma 4 E4B, but zero competing engines have been benchmarked yet; run frontier-bench across installed engines.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family gemma-4-e4b --mlx <mlx-dir> --engine-binary <orvlet-engine>",
    });
  }

  // 11. LFM 2.5 24B — Real local coding passRate + tokensPerSecond on Orvlet (competitors unmeasured).
  const lfmPath = "docs/parity-workstreams/receipts/p8-blocked-20261030/2927/lfm25-24b/lfm25-24b-report.json";
  if (existsSync(join(root, lfmPath))) {
    const lfm = readJson(root, lfmPath);
    const coding = lfm.tasks?.coding;
    const passRates = coding?.baseline?.passRates ?? [];
    const avgPass = passRates.length ? passRates.reduce((sum, v) => sum + v, 0) / passRates.length : null;
    specs.push({
      family: "lfm2.5-24b",
      displayName: "LFM 2.5 24B",
      checkpoint: "LFM2.5-24B (MLX)",
      measuredAt: lfm.startedAt,
      points: coding?.baseline?.tokensPerSecond > 0
        ? [{ engine: "orvlet-mlx", decodeTps: coding.baseline.tokensPerSecond, prefillTps: null, quality: avgPass, qualityMetric: "8-task local coding suite", parityNote: "baseline 2-run average", sourceKind: "task-tuning-2927", receiptPath: lfmPath }]
        : [],
      notMeasuredOverrides: { mtplx: "LFM 2.5 24B ships no MTP prediction heads" },
      specificPlan: "Orvlet measured 132.3 tok/s at 100% coding pass rate on LFM 2.5 24B; run competing engines (mlx-lm, llama.cpp, Ollama, oMLX) on the same checkpoint.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family lfm2.5-24b --mlx <mlx-dir> --engine-binary <orvlet-engine>",
    });
  }

  // 12. GLM 4.7 Flash — Family-eval receipt (Orvlet measured; competitors unmeasured).
  const glmPath = "docs/parity-workstreams/receipts/row2996-20261109-model-storage/eval/glm-4.7-flash-mlx-4bit.json";
  if (existsSync(join(root, glmPath))) {
    const glm = readJson(root, glmPath);
    const size2k = glm.bench?.sizes?.find((s) => s.requestedTokens === 2048) ?? glm.bench?.sizes?.[0];
    const parityOk = (glm.parity ?? []).filter((p) => p.exact || p.tolerated).length;
    specs.push({
      family: "glm-4.7-flash",
      displayName: "GLM 4.7 Flash",
      checkpoint: "glm-4.7-flash-mlx-4bit (MLX)",
      measuredAt: "2026-11-09T00:00:00.000Z",
      points: size2k?.decodeTpsMedian > 0
        ? [{ engine: "orvlet-mlx", decodeTps: size2k.decodeTpsMedian, prefillTps: size2k.prefillTpsMedian ?? null, quality: null, qualityMetric: null, parityNote: `${parityOk}/${(glm.parity ?? []).length} greedy reference prompts matched`, sourceKind: "family-eval", receiptPath: glmPath }]
        : [],
      notMeasuredOverrides: {},
      specificPlan: "Close the 4/8 greedy reference divergence on GLM 4.7 Flash and benchmark mlx-lm, Ollama, llama.cpp, and oMLX on the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family glm-4.7-flash --mlx <mlx-dir> --engine-binary <orvlet-engine>",
    });
  }

  // 13. MiniMax M2.1 — Honest trailing gap: Orvlet errored HTTP 400 while mlx-lm ran at 51.5 tok/s.
  const mmPath = "docs/parity-workstreams/receipts/row2915-20261108-n7-family/matrix/summary.json";
  if (existsSync(join(root, mmPath))) {
    const mmRows = readJson(root, mmPath);
    const mlxRow = mmRows.find((r) => r.runtime === "mlx-lm");
    const orvletRow = mmRows.find((r) => r.runtime === "orvlet-mlx");
    specs.push({
      family: "minimax-m2.1",
      displayName: "MiniMax M2.1 (REAP-40)",
      checkpoint: "minimax-m2.1-reap-40-4bit (MLX)",
      measuredAt: "2026-11-08T00:00:00.000Z",
      points: mlxRow?.perSize?.["512"]?.decodeTokensPerSecond > 0
        ? [{ engine: "mlx-lm", decodeTps: mlxRow.perSize["512"].decodeTokensPerSecond, prefillTps: mlxRow.perSize["4096"]?.prefillTokensPerSecond ?? null, quality: null, qualityMetric: null, parityNote: null, sourceKind: "perf-matrix", receiptPath: mmPath }]
        : [],
      notMeasuredOverrides: {
        "orvlet-mlx": orvletRow?.error ? "HTTP 400: model declares no reasoning protocol when enable_thinking is sent" : "Orvlet run failed on this checkpoint",
        mtplx: "MiniMax M2.1 ships no MTP prediction heads",
      },
      specificPlan: "Fix MiniMax M2.1 reasoning-protocol request handling (HTTP 400 when enable_thinking is sent) and re-run Orvlet MLX against mlx-lm (51.5 tok/s) with the 20-item quality suite.",
      rerunHint: "node scripts/frontier-bench-row2926.mjs --family minimax-m2.1 --mlx <mlx-dir> --engine-binary <orvlet-engine>",
    });
  }

  return specs;
}
