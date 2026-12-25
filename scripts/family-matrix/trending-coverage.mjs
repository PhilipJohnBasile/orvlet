#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1721: report exact outstanding load/chat evidence; verdict labels are advisory only.
// node scripts/family-matrix/trending-coverage.mjs --snapshot <file> [--out <md>]
//   [--json <json>] [--receipts <receipt root>]
import { promises as fs } from "node:fs";
import { join } from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  const value = process.argv[++i];
  if (!["--snapshot", "--out", "--json", "--receipts"].includes(key) || !value || value.startsWith("--")) {
    throw new Error(`Invalid option or missing value: ${key}`);
  }
  args.set(key, value);
}
if (!args.has("--snapshot")) throw new Error("--snapshot <file> is required; select the intended date explicitly");
const snapshotPath = args.get("--snapshot");
const snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
if (snapshot.schema !== "orvlet.trending-model-families.v1" || !Array.isArray(snapshot.families) || !snapshot.pipelines) {
  throw new Error("Invalid trending snapshot");
}
const inventory = JSON.parse(await fs.readFile(join(import.meta.dirname, "checkpoints.json"), "utf8"));
const receipts = args.get("--receipts") ?? join(import.meta.dirname, "../../docs/parity-workstreams/receipts");
const FAMILY_ALIASES = {
  "OpenAI gpt-oss": "gpt-oss", Qwen: "qwen", "Google Gemma": "gemma", DeepSeek: "deepseek", Mistral: "mistral",
  "Microsoft Phi": "phi", GLM: "glm", "Z.ai GLM": "glm", "NVIDIA Nemotron": "nemotron",
  "IBM Granite": "granite-olmo-smollm", "AI2 OLMo": "granite-olmo-smollm", "Hugging Face SmolLM": "granite-olmo-smollm",
  "Meta Llama": "llama", "Tencent Hunyuan": "falcon-hunyuan", "TII Falcon": "falcon-hunyuan",
  "Moonshot Kimi": "kimi-minimax", MiniMax: "kimi-minimax",
};
const directories = await fs.readdir(receipts, { withFileTypes: true });
async function verdictsOf(rowId) {
  if (!rowId) return [];
  const results = [];
  for (const entry of directories.filter((item) => item.isDirectory() && item.name.startsWith(`row${rowId}-`)).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(receipts, entry.name, "verdict.json");
    try {
      const data = JSON.parse(await fs.readFile(path, "utf8"));
      results.push({ path, verdict: data.verdict ?? "unlabelled", evidence: data.evidence ?? null });
    } catch (error) {
      if (error.code !== "ENOENT") results.push({ path, error: error.message });
    }
  }
  return results;
}
const allRows = Object.values(snapshot.pipelines).flat();
if (allRows.some((row) => typeof row.repo !== "string" || typeof row.family !== "string")) throw new Error("Invalid snapshot rows");
const families = [];
for (const family of snapshot.families) {
  // Derive counts from rows so older v1 snapshots with no unknownFitRepos remain honest.
  const rows = allRows.filter((row) => row.family === family.family);
  if (!rows.length) throw new Error(`Family has no snapshot rows: ${family.family}`);
  const fitting = rows.filter((row) => row.fits128GB4bit === true);
  const unknown = rows.filter((row) => typeof row.fits128GB4bit !== "boolean");
  const matrixFamily = FAMILY_ALIASES[family.family] ?? null;
  const matrix = inventory.families[matrixFamily];
  const verdicts = await verdictsOf(matrix?.row);
  const unresolved = fitting.length > 0 || unknown.length > 0;
  const identity = (row) => ({ repo: row.repo, modelType: row.modelType ?? null, ggufArchitecture: row.ggufArchitecture ?? null,
    pipelineClass: row.pipelineClass ?? null, familyIdentity: row.familyIdentity ?? null });
  families.push({
    grouping: family.family.startsWith("pipeline:") ? "source-declared exact pipeline class; operational group, not authoritative HF taxonomy" : "source-declared architecture/lineage group",
    family: family.family, bestRank: family.bestRank, fittingRows: fitting.length, unknownFitRows: unknown.length,
    totalRows: rows.length, fittingRepos: [...new Map(fitting.map((row) => [row.repo, identity(row)])).values()],
    unknownFitRepos: [...new Map(unknown.map((row) => [row.repo, identity(row)])).values()],
    registration: { registered: rows.filter((row) => row.engineArchitectureRegistered === true || row.engineGGUFArchitectureKnown === true).length,
      unregisteredTypes: family.unsupportedTypes ?? [], note: "Pipeline grouping grants no engine support or fit/runtime acceptance. Registration is not load/chat proof; missing source checkouts are not refusal evidence" },
    familyRank: family.familyRank ?? null, matrixFamily, row: matrix?.row ?? null, verdicts,
    status: unresolved ? "proof required" : "estimated non-fitting",
    reason: unresolved
      ? "No checkpoint-specific load and correct-chat evidence has been established by this report. Missing/Partial/HAVE verdicts are not cannot-run reasons."
      : `All ${rows.length} sampled rows exceed the ${snapshot.memoryGB} GB 4-bit fit estimate (${snapshot.fitRule}); not a runtime refusal.`,
    nextEvidence: unresolved ? [
      ...(fitting.length ? ["For this family, pin a fitting checkpoint and Engine source/build identity; retain load success, prompt, meaningful chat response and correctness assessment, or an evidenced cannot-run reason."] : []),
      ...(unknown.length ? ["Resolve parameter/fit metadata for the exact unknown repos; do not discard them as non-fitting."] : []),
    ] : [],
  });
}
const unresolved = families.filter((family) => family.status === "proof required").length;
const identityGaps = snapshot.unresolvedIdentityRows ?? [];
const report = { identityGaps, intakeComplete: snapshot.sampling?.familyRankingEstablished === true, schema: "orvlet.trending-coverage.v2", snapshotPath, takenAt: snapshot.takenAt,
  sampling: snapshot.sampling ?? { unit: "repositories per pipeline", familyRankingEstablished: false },
  originalCriterionProven: false, covered: 0, unresolved, estimatedNonFitting: families.length - unresolved, families };
const cell = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("|", "&#124;").replaceAll(/\r?\n/gu, " ");
const lines = ["# Trending families coverage (row 1721)", "",
  `Snapshot ${snapshot.takenAt}: ${families.length} identified families. Distinct-family intake ${snapshot.sampling?.familyRankingEstablished ? "established under the recorded source grouping rule" : "NOT PROVEN"}; unresolved identity rows ${identityGaps.length}.`,
  `Intake stop: ${snapshot.sampling?.stopReason ?? "legacy repository sample"}. Source grouping is not an authoritative HF family taxonomy.`,
  "Registered types and family verdict labels do not prove load/chat correctness. Every unresolved family remains outstanding; an evidence gap is not a cannot-run reason.", "",
  "| Trending family | Best rank | Fit / unknown / total rows | Family receipt pointers (advisory) | Status | Evidence gap or fit estimate |",
  "| --- | --- | --- | --- | --- | --- |",
  ...families.map((family) => `| ${[family.family, `#${family.bestRank}`, `${family.fittingRows} / ${family.unknownFitRows} / ${family.totalRows}`,
    family.verdicts.map((v) => `${v.path}: ${v.verdict ?? v.error}`).join("; ") || (family.row ? `row ${family.row}: no verdict` : "no matrix row"),
    family.status, family.reason].map(cell).join(" | ")} |`), "",
  `Covered ${report.covered}; unresolved ${unresolved}; estimated non-fitting ${report.estimatedNonFitting}. Original criterion NOT PROVEN.`,
];
if (args.has("--json")) await fs.writeFile(args.get("--json"), `${JSON.stringify(report, null, 2)}\n`);
if (args.has("--out")) await fs.writeFile(args.get("--out"), `${lines.join("\n")}\n`);
else console.log(lines.join("\n"));
