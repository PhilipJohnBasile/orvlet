// SPDX-License-Identifier: Apache-2.0
// Row 3362 proof-integrity hardening: every known-dirty mutant of a runtime promotion receipt or a
// retrieval claim capsule must be rejected (specs/parity-ledger-maintenance.md, "Runtime promotion
// receipts"; specs/claim-capsules-and-verifier-receipts.md, retrievalGate). Pure CPU, no model.
// Run with: pnpm exec tsx --test tests/proof-integrity-mutants.row3362.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hashClaimCapsuleReceiptData,
  validateClaimCapsule,
  type ClaimCapsule,
  type ClaimCapsuleValidationOptions,
} from "../packages/shared/src/claim-capsule.ts";
import { runtimeContractFor, verifyRuntimePromotion } from "../scripts/lib/runtime-promotion-receipt.mjs";

type Component = { role: string; backend: string; format: string; sha256: string };
type Receipt = { rowId: number; profile: string; draftMethod: string; codePath: string[]; components: Component[]; servingProfile?: string };

const GENERAL = 1361;

test("row 3362: 100% of known-dirty runtime receipt mutants are rejected", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "proof-integrity-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registered = runtimeContractFor(3360) as { components: Omit<Component, "sha256">[]; codePath: string[] };
  const components: Component[] = registered.components.map((c, i) => ({ ...c, sha256: String(i + 1).repeat(64) }));
  const contract = runtimeContractFor(3360, { runtimeContract: { components } });
  const path = "docs/parity-workstreams/receipts/row3360.json";
  for (const file of [path, ...registered.codePath]) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "");
  }
  const clean: Receipt = { rowId: 3360, profile: "exact", draftMethod: "eagle3", codePath: registered.codePath, components };
  async function verify(receipt: unknown, sha?: string) {
    const bytes = JSON.stringify(receipt);
    await writeFile(join(root, path), bytes);
    await verifyRuntimePromotion(root, 3360, { path, sha256: sha ?? createHash("sha256").update(bytes).digest("hex") }, contract);
  }
  await verify(clean); // positive control

  const mutants: Array<[string, () => Promise<unknown>]> = [
    ["swapped GGUF for MLX format", () => verify({ ...clean, components: components.map((c, i) => i ? c : { ...c, backend: "llama.cpp", format: "gguf" }) })],
    ["missing fimSidecar component", () => verify({ ...clean, components: components.filter((c) => c.role !== "fimSidecar") })],
    ["altered artifact SHA-256", () => verify({ ...clean, components: components.map((c, i) => i === 1 ? { ...c, sha256: "f".repeat(64) } : c) })],
    ["fast profile masquerading as exact", () => verify({ ...clean, servingProfile: "fast" })],
    ["fast receipt for an exact contract", () => verify({ ...clean, profile: "fast" })],
    ["missing shipping codePath entry", () => verify({ ...clean, codePath: clean.codePath.slice(0, -1) })],
    ["reordered shipping codePath", () => verify({ ...clean, codePath: [...clean.codePath].reverse() })],
    ["wrong draft method", () => verify({ ...clean, draftMethod: "mtp" })],
    ["extra unregistered component", () => verify({ ...clean, components: [...components, components[0]!] })],
    ["receipt for another row", () => verify({ ...clean, rowId: 3359 })],
    ["receipt bytes differ from the bound digest", () => verify(clean, "a".repeat(64))],
    ["self-supplied contract in the promotion change", async () => runtimeContractFor(3360, undefined, { versionIndex: GENERAL, change: { status: "Have", runtimeContract: contract } })],
    ["unregistered model row promoted without a frozen contract", async () =>
      runtimeContractFor(4000, { feature: "Native MLX Swift example decoder", status: "Partial" }, { versionIndex: GENERAL, change: { status: "Have" } })],
    ["unregistered FIM row with an incomplete frozen contract", async () =>
      runtimeContractFor(4001, { feature: "FIM ranker", status: "Partial", runtimeContract: { profile: "exact", components } }, { versionIndex: GENERAL, change: { status: "Have" } })],
  ];
  let rejected = 0;
  for (const [name, run] of mutants) {
    await assert.rejects(run, undefined, name);
    rejected += 1;
  }
  assert.equal(rejected / mutants.length, 1);
});

const cases = Array.from({ length: 64 }, (_, i) => ({ caseId: `c${i}`, repoId: `r${i % 7}`, candidate: 0.72, baseline: 0.58 }));
const manifest = (rows: typeof cases) => hashClaimCapsuleReceiptData(rows.map(({ repoId, caseId }) => [repoId, caseId]));
const SHA = manifest(cases);

function capsule(rows: unknown, holdout: Record<string, unknown> = {}): ClaimCapsule {
  const data = rows === undefined ? { fcfAt1: 0.72 } : { retrievalCases: rows };
  return {
    version: 1,
    capsule: "row3362-retrieval",
    state: "verdict",
    title: "Retriever clears a blind unseen-repo holdout",
    claim: "Candidate beats BM25+symbol on unseen repositories.",
    registered: { decisionRule: "Paired 95% CI lower bound > 0.", registeredAt: "2026-11-25T10:00:00Z", positiveControl: "Frozen parity fixture." },
    environment: { mode: "pure-cpu" },
    rerun: { command: "cargo test --release" },
    receipt: { sha256: hashClaimCapsuleReceiptData(data), recordedAt: "2026-11-25T10:30:00Z", positiveControlObserved: true, data },
    verdict: { outcome: "cleared", summary: "Cleared." },
    governance: {
      candidateRevision: "rev-1",
      retrievalGate: {
        rankerAudit: { rankerFilesAudited: ["src/score.rs"], hardcodedRepoPathBoosts: false, literalBenchmarkLookupMatches: [] },
        blindHoldout: {
          holdoutSliceSha256: SHA, unseenRepoCount: 7, postCutoffCaseCount: 64, trainingOverlapRepoCount: 0,
          baselineName: "bm25+symbol", candidateMetric: 0.72, baselineMetric: 0.58, statisticallyPositiveLift: true,
          ...holdout,
        },
      },
    },
  } as ClaimCapsule;
}

test("row 3362: 100% of known-dirty retrieval capsule mutants are rejected", () => {
  const options: ClaimCapsuleValidationOptions = { expectedHoldoutSha256: SHA, agentReadableRoots: ["/Users/dev/repo"] };
  const clean = validateClaimCapsule(capsule(cases), options);
  assert.equal(clean.valid, true, JSON.stringify(clean.findings)); // positive control
  // The flag is advisory: omitting it still clears from raw paired proof alone.
  assert.equal(validateClaimCapsule(capsule(cases, { statisticallyPositiveLift: undefined }), options).valid, true);

  const noisy = cases.map((row, i) => ({ ...row, candidate: Number(i < 33), baseline: Number(i >= 33) }));
  const negative = cases.map((row) => ({ ...row, candidate: 0.5, baseline: 0.6 }));
  const mutants: Array<[string, ClaimCapsule, ClaimCapsuleValidationOptions, string]> = [
    ["aggregate-only capsule", capsule(undefined), options, "caller_supplied_lift_rejected"],
    ["forged lift on a non-significant paired diff", capsule(noisy, { candidateMetric: 33 / 64, baselineMetric: 31 / 64 }), options, "caller_supplied_lift_rejected"],
    ["forged lift on a negative paired diff with inflated means", capsule(negative), options, "caller_supplied_lift_rejected"],
    ["forged lift on a negative paired diff", capsule(negative, { candidateMetric: 0.5, baselineMetric: 0.6 }), options, "caller_supplied_lift_rejected"],
    ["wrong frozen manifest SHA", capsule(cases), { ...options, expectedHoldoutSha256: "b".repeat(64) }, "invalid_retrieval_gate"],
    ["no independent manifest pin", capsule(cases), { agentReadableRoots: ["/Users/dev/repo"] }, "invalid_retrieval_gate"],
    ["duplicate caseIds", capsule(cases.map((row) => ({ ...row, caseId: "same" }))), options, "invalid_retrieval_gate"],
    ["reordered cases", capsule(cases.slice().reverse()), options, "invalid_retrieval_gate"],
    ["dropped case", capsule(cases.slice(1)), options, "invalid_retrieval_gate"],
    ["relative holdout labels path", capsule(cases, { holdoutLabelsPath: "eval/holdout-labels.jsonl" }), options, "holdout_isolation_violation"],
    ["holdout labels inside the repository", capsule(cases, { holdoutLabelsPath: "/Users/dev/repo/eval/../eval/labels.jsonl" }), options, "holdout_isolation_violation"],
    ["probed labels inside the agent workspace and world-readable", capsule(cases), {
      ...options,
      holdoutIsolation: { labelsPath: "/Users/dev/repo/labels.jsonl", insideRepository: true, insideAgentWorkspace: true, groupOrWorldWritable: true, worldReadable: true },
    }, "holdout_isolation_violation"],
    ["repo-path memorization in the ranker", capsule(cases), {
      ...options,
      rankerSources: { "src/ranker.rs": 'if path.ends_with("requests/sessions.py") { score += 4.0; }\n' },
    }, "benchmark_lookup_memorization"],
    ["training-overlap repository", capsule(cases, { trainingOverlapRepoCount: 1 }), options, "holdout_repo_leakage"],
  ];
  let rejected = 0;
  for (const [name, mutant, mutantOptions, reason] of mutants) {
    const result = validateClaimCapsule(mutant, mutantOptions);
    assert.equal(result.valid, false, name);
    assert.equal(result.checks.retrievalGate, false, name);
    assert.ok(result.reasons.includes(reason), `${name}: ${result.reasons.join(", ")}`);
    rejected += 1;
  }
  assert.equal(rejected / mutants.length, 1);
});
