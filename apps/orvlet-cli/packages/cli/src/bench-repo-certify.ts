// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CLI score-once n=60 holdout certification mode (`orvlet bench repo --certify-holdout <file>
// --holdout-seal <seal.json>`, Row 3425, specs/council-r2-wave-b1-cli-wiring.md).
import { resolve } from "node:path";
import { z } from "zod";
import {
  runHoldoutCertification,
  type HoldoutCertificationReceipt,
} from "@orvlet/services/eval/holdoutCertificationRunner";
import { readBenchFile, sha256Schema, writeExclusiveBenchFile } from "./bench-repo-replay-input.js";

const taskSchema = z.strictObject({
  id: z.string().trim().min(1).max(256),
  repo: z.string().trim().min(1).max(256),
});

const armSchema = z.strictObject({
  modelId: z.string().trim().min(1).max(512),
  isCloudHosted: z.boolean().optional(),
  licenseClass: z.enum(["open_weights", "proprietary_cloud"]).optional(),
  quarantine: z.enum(["local_open", "internal_eval_only"]).optional(),
});

const certifyHoldoutInputSchema = z.strictObject({
  schemaVersion: z.literal(1),
  benchmarkId: z.string().trim().min(1).max(256),
  holdoutManifestSha256: sha256Schema,
  registeredBudgetMs: z.number().int().positive(),
  baselineBudgetMs: z.number().int().positive(),
  candidateBudgetMs: z.number().int().positive(),
  candidate: armSchema,
  baseline: armSchema,
  devTasks: z.array(taskSchema).min(1).max(500),
  sealedTasks: z.array(taskSchema).length(60),
  outcomes: z.array(z.strictObject({
    id: z.string().trim().min(1).max(256),
    baseline: z.boolean(),
    candidate: z.boolean(),
  })).length(60),
  sealedAtIso: z.string().min(1).max(128).optional(),
});

export type BenchRepoCertifyResult =
  | { readonly status: "usage"; readonly message: string }
  | { readonly status: "failed"; readonly error: unknown }
  | { readonly status: "certified"; readonly receipt: HoldoutCertificationReceipt };

export async function runBenchRepoCertifyMode(
  baseDir: string,
  options: {
    readonly certifyHoldout?: string;
    readonly holdoutSeal?: string;
    readonly output?: string;
    readonly harvestOutput?: string;
    readonly manifest?: string;
    readonly live?: boolean;
    readonly attemptsFile?: string;
    readonly dryRun?: boolean;
    readonly historyFile?: string;
    readonly positionals: readonly string[];
  },
): Promise<BenchRepoCertifyResult> {
  if (
    !options.certifyHoldout?.trim() ||
    !options.holdoutSeal?.trim() ||
    options.positionals.length > 0 ||
    options.manifest !== undefined ||
    options.live ||
    options.attemptsFile !== undefined ||
    options.dryRun ||
    options.historyFile !== undefined
  ) {
    return {
      status: "usage",
      message:
        "--certify-holdout requires --holdout-seal <path> and cannot combine with --manifest, --live, --attempts-file, --dry-run or --history-file.",
    };
  }
  try {
    const rawBytes = await readBenchFile(resolve(baseDir, options.certifyHoldout.trim()), "Holdout certification bundle");
    const parsed = certifyHoldoutInputSchema.parse(JSON.parse(rawBytes.toString("utf8")));
    const receipt = await runHoldoutCertification({
      benchmarkId: parsed.benchmarkId,
      holdoutManifestSha256: parsed.holdoutManifestSha256,
      sealPath: resolve(baseDir, options.holdoutSeal.trim()),
      devTasks: parsed.devTasks,
      sealedTasks: parsed.sealedTasks,
      registeredBudgetMs: parsed.registeredBudgetMs,
      baselineBudgetMs: parsed.baselineBudgetMs,
      candidateBudgetMs: parsed.candidateBudgetMs,
      candidate: parsed.candidate,
      baseline: parsed.baseline,
      outcomes: parsed.outcomes,
      ...(parsed.sealedAtIso ? { sealedAtIso: parsed.sealedAtIso } : {}),
      ...(options.harvestOutput ? { requireHarvestEligible: true } : {}),
    });
    if (options.output?.trim()) {
      await writeExclusiveBenchFile(
        resolve(baseDir, options.output.trim()),
        `${JSON.stringify(receipt, null, 2)}\n`,
      );
    }
    return { status: "certified", receipt };
  } catch (error) {
    return { status: "failed", error };
  }
}
