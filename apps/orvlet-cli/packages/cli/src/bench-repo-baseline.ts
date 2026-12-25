// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { RepoBenchManifest } from "@orvlet/shared/cli-and-ops/repo-bench-harness";
import { readBenchFile, sha256Schema } from "./bench-repo-replay-input.js";

const baselineReport = z.object({
  object: z.literal("orvlet.benchRepo"),
  mode: z.literal("run"),
  manifestSourceSha256: sha256Schema,
  baseline: z.never().optional(),
  shootout: z.object({
    schemaVersion: z.literal("repo_bench_report_v1"),
    manifestSha256: sha256Schema,
    outcomes: z.array(z.object({
      modelId: z.string(),
      taskId: z.string(),
      passed: z.boolean(),
      setupPassed: z.boolean(),
    })),
  }),
});

export interface MarginalBaseline {
  solved: ReadonlySet<string>;
  receipt: { modelId: string; sha256: string; pilotTaskCount: number; excludedTaskIds: string[] };
}

export async function readMarginalBaseline(input: {
  path: string;
  expectedSha256: string;
  manifest: RepoBenchManifest;
  manifestSourceSha256: string;
  modelId: string;
}): Promise<MarginalBaseline> {
  const expected = sha256Schema.parse(input.expectedSha256);
  const bytes = await readBenchFile(input.path, "Baseline report");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expected) throw new Error("Baseline report SHA-256 differs from the pinned bytes.");
  const report = baselineReport.parse(JSON.parse(bytes.toString("utf8")));
  const normalized = createHash("sha256").update(JSON.stringify(input.manifest)).digest("hex");
  if (report.manifestSourceSha256 !== input.manifestSourceSha256 || report.shootout.manifestSha256 !== normalized) {
    throw new Error("Baseline report does not match the pinned pilot manifest.");
  }
  const expectedTasks = new Set(input.manifest.tasks.map((task) => task.id));
  const solved = new Set<string>();
  for (const outcome of report.shootout.outcomes) {
    if (outcome.modelId !== input.modelId) continue;
    if (!outcome.setupPassed || !expectedTasks.delete(outcome.taskId)) throw new Error("Invalid baseline task coverage.");
    if (outcome.passed) solved.add(outcome.taskId);
  }
  if (expectedTasks.size) throw new Error("Baseline report does not cover every pilot task.");
  return { solved, receipt: {
    modelId: input.modelId, sha256, pilotTaskCount: input.manifest.tasks.length,
    excludedTaskIds: input.manifest.tasks.filter((task) => solved.has(task.id)).map((task) => task.id),
  } };
}
